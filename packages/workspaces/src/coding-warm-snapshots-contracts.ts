import { z } from 'zod';

const repositorySchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/);

const branchSchema = z.string().trim().min(1).max(255);

export const codingWarmSnapshotItemSchema = z.object({
  repository: repositorySchema,
  branch: branchSchema,
  baseTemplate: z.string().min(1).max(64),
  snapshotName: z.string().min(1).max(64),
  revision: z.number().int().min(1),
  commitSha: z.string(),
  status: z.enum(['building', 'ready', 'failed']),
  lastError: z.string().nullable(),
  builtAt: z.string().nullable(),
  lastUsedAt: z.string(),
  updatedAt: z.string(),
});

export const codingRepoSettingItemSchema = z.object({
  repository: repositorySchema,
  setupCommand: z.string().nullable(),
  updatedAt: z.string(),
});

export const workspaceCodingWarmSnapshotsSchema = z.object({
  canManage: z.boolean(),
  snapshots: z.array(codingWarmSnapshotItemSchema),
  repoSettings: z.array(codingRepoSettingItemSchema),
});

export const saveCodingRepoSetupSchema = z.object({
  repository: repositorySchema,
  setupCommand: z.string().trim().max(4096).nullable(),
});

export const rebuildCodingWarmSnapshotSchema = z.object({
  repository: repositorySchema,
  branch: branchSchema,
});

export const rebuildCodingWarmSnapshotReceiptSchema = z.object({
  accepted: z.boolean(),
});

export const deleteCodingWarmSnapshotSchema = z.object({
  repository: repositorySchema,
  branch: branchSchema,
  baseTemplate: z.string().trim().min(1).max(64).optional(),
});

export type CodingWarmSnapshotItem = z.infer<typeof codingWarmSnapshotItemSchema>;
export type CodingRepoSettingItem = z.infer<typeof codingRepoSettingItemSchema>;
export type WorkspaceCodingWarmSnapshots = z.infer<typeof workspaceCodingWarmSnapshotsSchema>;
export type SaveCodingRepoSetupCommand = z.infer<typeof saveCodingRepoSetupSchema>;
export type RebuildCodingWarmSnapshotCommand = z.infer<typeof rebuildCodingWarmSnapshotSchema>;
export type DeleteCodingWarmSnapshotCommand = z.infer<typeof deleteCodingWarmSnapshotSchema>;
