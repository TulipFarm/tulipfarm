import { z } from 'zod';
import { createHash } from 'node:crypto';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import type { SkillImportView } from './skill-import-contracts.ts';
import type { HumanActor, SourceDependency } from '@tulipfarm/access';
import { AccessDenied } from '@tulipfarm/access';
import type { FileBytes } from '@tulipfarm/files';
import type { AgentStorage } from './store.ts';
import { createWorkspaceSkills } from './workspace-skills.ts';
import { createSkillObjects } from './skill-objects.ts';
import { createSkillImports } from './skill-imports.ts';
import { skillPackageSchema, skillPathSchema, SkillPackageError } from './skill-package-contracts.ts';
import { workspaceSkillDefinitionSchema } from './workspace-skill-contracts.ts';
import type { SkillPackageFile } from './skill-packages.ts';
import { inspectSkillFiles } from './skill-package-review.ts';
import { derivedId } from './agent-trigger-workflows.ts';
import { isAutoWorkspace } from './chat-action-review.ts';
import { requiresManualSkillReview } from './skill-learning.ts';

export const skillDraftInputSchema = z
  .strictObject({
    expectedVersion: z.number().int().nonnegative(),
    definition: workspaceSkillDefinitionSchema.omit({ package: true }).optional(),
    files: z
      .array(
        z.strictObject({
          path: skillPathSchema,
          content: z.string().nullable(),
          encoding: z.enum(['utf8', 'base64']).default('utf8'),
        }),
      )
      .min(1)
      .optional(),
  })
  .refine(
    input => (input.definition === undefined) !== (input.files === undefined),
    'Supply package file changes or a legacy procedure, not both',
  );

function procedureFile(definition: NonNullable<z.infer<typeof skillDraftInputSchema>['definition']>) {
  if ('package' in definition) throw new SkillPackageError('invalid-package');
  const name = definition.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64)
    .replace(/-$/, '');
  return {
    path: 'SKILL.md',
    bytes: Buffer.from(
      `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(definition.description ?? definition.name)}\n---\n${definition.instructions}\n`,
    ),
  };
}

export function createSkillTools(runtime: AgentStorage, bytes?: Pick<FileBytes, 'putIfAbsent' | 'read'>) {
  const skills = createWorkspaceSkills(runtime),
    imports = createSkillImports(runtime);
  const objects = bytes ? createSkillObjects(runtime, bytes) : null;
  const draftReceipt = (view: SkillImportView, auto: boolean) => {
    const installsItself =
      auto && !view.input.reviewFirst && ['pending', 'pending-review', 'reviewing'].includes(view.status);
    return {
      ...(installsItself ? { installsItself } : {}),
      importId: view.id,
      status: view.status,
      receipts: view.receipts,
      instruction:
        view.status === 'installed'
          ? 'The exact package is installed and enabled. Use the saved receipts; do not prepare it again.'
          : installsItself
            ? 'The safety review is running. The skill installs by itself when it passes; a card asks the person only if the review finds a risk. Do not ask the person to approve, save or enable it, and do not say that it is installed yet.'
            : ['pending', 'pending-review', 'reviewing', 'ready'].includes(view.status)
              ? 'The skill review card is open. Its safety review may still be running. Tell the person to review this card when it is ready; do not say that no card was created. Only the human can install and enable it; chat text is not approval.'
              : undefined,
    };
  };
  async function resolveSkillFiles(
    workspaceId: string,
    actor: HumanActor,
    skillId: string,
    input: z.infer<typeof skillDraftInputSchema>,
  ): Promise<{
    files: SkillPackageFile[];
    hadPackage: boolean;
    target: { id: string; expectedVersion: number } | undefined;
  }> {
    let files: SkillPackageFile[] = [];
    let hadPackage = false;
    let target: { id: string; expectedVersion: number } | undefined;
    if (input.expectedVersion > 0) {
      if (skillId === 'new') throw new SkillPackageError('import-conflict');
      const detail = await skills.read(workspaceId, actor, skillId);
      if (!detail.management || detail.management.version !== input.expectedVersion)
        throw new SkillPackageError('import-conflict');
      target = { id: skillId, expectedVersion: input.expectedVersion };
      if (detail.definition.package) {
        hadPackage = true;
        files = await objects!.readFiles(workspaceId, detail.definition.package);
      }
      const current = await skills.read(workspaceId, actor, skillId);
      if (!current.management || current.management.version !== input.expectedVersion)
        throw new SkillPackageError('import-conflict');
    }
    if (input.definition) {
      files = [...files.filter(file => file.path !== 'SKILL.md'), procedureFile(input.definition)];
    } else {
      const map = new Map(files.map(file => [file.path, file]));
      const changed = new Set<string>();
      for (const change of input.files ?? []) {
        if (changed.has(change.path)) throw new SkillPackageError('invalid-package');
        changed.add(change.path);
        if (change.content === null) map.delete(change.path);
        else {
          const content = Buffer.from(change.content, change.encoding);
          if (change.encoding === 'base64' && content.toString('base64') !== change.content)
            throw new SkillPackageError('invalid-package');
          map.set(change.path, { path: change.path, bytes: content });
        }
      }
      files = [...map.values()];
    }
    return { files, hadPackage, target };
  }
  async function draft(
    workspaceId: string,
    actor: HumanActor,
    id: string,
    skillId: string,
    input: z.infer<typeof skillDraftInputSchema>,
    origin: readonly SourceDependency[],
    source: 'chat' | 'manual' = 'chat',
    reviewFirst = false,
  ) {
    const auto = await isAutoWorkspace(runtime, workspaceId, actor);
    if (!objects) throw new SkillPackageError('package-unavailable');
    const requestDigest = createHash('sha256')
      .update(canonicalJson({ skillId, input, origin, ...(source === 'manual' ? { source } : {}) }))
      .digest('hex');
    const replay = await imports.replayDraft(workspaceId, actor, id, requestDigest);
    if (replay) return draftReceipt(replay, auto);
    const { files, target } = await resolveSkillFiles(workspaceId, actor, skillId, input);
    const view = await imports.draft(
      workspaceId,
      actor,
      id,
      files,
      origin,
      objects,
      target,
      requestDigest,
      source,
      reviewFirst,
    );
    return draftReceipt(view, auto);
  }
  async function readFile(
    workspaceId: string,
    actor: HumanActor,
    skillId: string,
    revision: string,
    path: string,
    offset = 0,
  ) {
    if (!objects) throw new SkillPackageError('package-unavailable');
    const [skill] = await skills.resolve(workspaceId, actor, [{ id: skillId, revision }]);
    if (!skill || !('package' in skill) || !skill.package) throw new AccessDenied();
    const bytes = await objects.readFile(workspaceId, skillPackageSchema.parse(skill.package), path);
    await skills.resolve(workspaceId, actor, [{ id: skillId, revision }]);
    let text: string;
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return {
        skillId,
        revision,
        path,
        kind: 'binary',
        size: bytes.byteLength,
        instruction: 'This is a binary asset, not text. Use it only through the isolated script runtime.',
      };
    }
    if (text.includes('\0')) return { skillId, revision, path, kind: 'binary', size: bytes.byteLength };
    return {
      skillId,
      revision,
      path,
      kind: 'text',
      text: text.slice(offset),
      nextOffset: null,
    };
  }
  async function prepareAndActivate(
    workspaceId: string,
    actor: HumanActor,
    id: string,
    input: z.infer<typeof skillDraftInputSchema>,
    sources: readonly SourceDependency[],
    url: string,
    requestId: string = id,
  ) {
    if (!objects) return null;
    if (input.expectedVersion > 0 && (await requiresManualSkillReview(runtime, workspaceId, id))) return null;
    if (input.files?.some(file => file.content !== null && (file.encoding !== 'utf8' || !file.path.endsWith('.md'))))
      return null;
    let resolved: Awaited<ReturnType<typeof resolveSkillFiles>>;
    try {
      resolved = await resolveSkillFiles(workspaceId, actor, id, input);
    } catch {
      return null;
    }
    if (resolved.files.some(file => !file.path.endsWith('.md'))) return null;
    const inspected = inspectSkillFiles(resolved.files, false);
    if (inspected.findings.length || inspected.unreviewedFiles.length) return null;
    const needsPackage = Boolean(input.files) || resolved.hadPackage;
    let prepared = null;
    if (needsPackage) {
      try {
        prepared = await objects.stage(workspaceId, actor, requestId, resolved.files, sources);
      } catch {
        return null;
      }
    }
    const definition = prepared?.definition ?? input.definition;
    if (!definition || (!input.definition?.description && !prepared)) return null;
    return async (bound: AgentStorage) => {
      const workspaceSkills = createWorkspaceSkills(bound);
      const saved = await workspaceSkills.save(
        workspaceId,
        actor,
        id,
        { requestId, expectedVersion: input.expectedVersion, definition },
        sources,
        prepared?.id,
      );
      const receipt = await workspaceSkills.review(workspaceId, actor, id, {
        requestId: derivedId('skill-review', requestId, id),
        expectedVersion: saved.version,
        revision: saved.savedRevision,
      });
      return {
        skillId: id,
        skillName: definition.name,
        receipt,
        url,
        status: 'saved',
        decision: 'workspace-policy',
        enabled: true,
        instruction: 'Link to the saved and active skill. Do not ask the person to save or enable it again.',
      };
    };
  }
  return { draft, readFile, prepareAndActivate };
}
