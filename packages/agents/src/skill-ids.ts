import { z } from 'zod';

export const builtinSkillIdSchema = z.enum([
  'table-authoring',
  'package-install',
  'agent-authoring',
  'workspace-skill-authoring',
  'workflow-authoring',
  'app-authoring',
  'diagnose',
  'browser-setup',
  'word-document',
  'excel-workbook',
  'powerpoint-deck',
  'google-docs',
  'google-sheets',
  'google-slides',
  'github-investigation',
  'planning',
]);
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const skillIdSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/)
  .refine(value => !uuidPattern.test(value), 'Skill slug must not be a UUID');
export const skillReferenceSchema = z.string().regex(/^references\/[a-z0-9][a-z0-9-]*\.md$/);
export const skillScriptSchema = z.string().regex(/^scripts\/[a-z0-9][a-z0-9._-]*\.(?:sh|bash|py|js|mjs|cjs)$/);
export const skillResourceSchema = z.union([skillReferenceSchema, skillScriptSchema]);
export const skillScriptLanguageSchema = z.enum(['bash', 'python', 'node']);
export type OfficialSkillScriptLanguage = z.infer<typeof skillScriptLanguageSchema>;
export function isWorkspaceSkillId(id: string): boolean {
  return uuidPattern.test(id);
}
export function inferSkillScriptLanguage(path: string): OfficialSkillScriptLanguage {
  if (/\.(?:sh|bash)$/i.test(path)) return 'bash';
  if (/\.py$/i.test(path)) return 'python';
  return 'node';
}
export const builtinSkillRevision = 'latest';
export const skillSelectionSchema = z.strictObject({
  id: skillIdSchema,
  revision: z.union([z.literal(builtinSkillRevision), z.string().regex(/^[1-9][0-9]*$/)]),
});
export const skillSelectionsSchema = z
  .array(skillSelectionSchema)
  .max(16)
  .refine(
    selections => new Set(selections.map(selection => selection.id)).size === selections.length,
    'Select each skill once',
  );
