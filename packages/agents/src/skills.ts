import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import type { z } from 'zod';
import {
  builtinSkillIdSchema,
  builtinSkillRevision,
  inferSkillScriptLanguage,
  type skillSelectionsSchema,
} from './skill-ids.ts';
import { listOfficialSkills, readOfficialSkillEntry } from './official-skills.ts';

export { builtinSkillIdSchema, skillIdSchema, skillSelectionSchema, skillSelectionsSchema } from './skill-ids.ts';

const root = new URL('../skills/', import.meta.url);

function loadSkill(id: z.infer<typeof builtinSkillIdSchema>) {
  const match = /^---\n([\s\S]*?)\n---\n\n([\s\S]*)$/.exec(readFileSync(new URL(`${id}/SKILL.md`, root), 'utf8'));
  if (!match) throw new Error(`Invalid built-in skill ${id}`);
  const meta = new Map(
    match[1]!.split('\n').map(line => [line.slice(0, line.indexOf(': ')), line.slice(line.indexOf(': ') + 2)]),
  );
  const name = meta.get('title'),
    description = meta.get('description');
  if (meta.get('name') !== id || !name || !description) throw new Error(`Invalid built-in skill ${id}`);
  const references = new URL(`${id}/references/`, root);
  const tools = (meta.get('tools') ?? '').split(/\s+/).filter(Boolean);
  if (tools.length > 32 || tools.some(tool => !/^[a-z][a-zA-Z0-9.]{0,63}$/.test(tool)))
    throw new Error(`Invalid built-in skill tools ${id}`);
  const resources = existsSync(references)
    ? Object.fromEntries(
        readdirSync(references)
          .sort()
          .map(file => [`references/${file}`, readFileSync(new URL(file, references), 'utf8')]),
      )
    : {};
  return {
    skill: { id, revision: builtinSkillRevision, name, description, instructions: match[2]!.trimEnd() },
    tools,
    resources,
  };
}

const loaded = builtinSkillIdSchema.options.map(loadSkill);
export const skills = loaded.map(({ skill }) => skill);
const builtinById = new Map<string, (typeof skills)[number]>(skills.map(skill => [skill.id, skill]));
const resourcesById = new Map<string, Record<string, string>>(
  loaded.map(({ skill, resources }) => [skill.id, resources]),
);
const toolsById = new Map<string, readonly string[]>(loaded.map(({ skill, tools }) => [skill.id, tools]));

export function builtinSkillTools(id: string): readonly string[] {
  return toolsById.get(id) ?? [];
}

function officialEntryToSkill(
  official: NonNullable<ReturnType<typeof readOfficialSkillEntry>>,
  revision: string = official.revision,
) {
  return {
    id: official.id,
    revision,
    name: official.name,
    description: official.description,
    instructions: official.instructions,
  };
}

export function resolveSelectedSkill(selection: z.infer<typeof skillSelectionsSchema>[number]) {
  const builtin = builtinById.get(selection.id);
  if (builtin) return { ...builtin, revision: selection.revision };
  const official = readOfficialSkillEntry(selection.id);
  if (!official) return undefined;
  return officialEntryToSkill(official, selection.revision);
}

export function resolveSelectedSkills(selections: z.infer<typeof skillSelectionsSchema> = []) {
  return selections.map(selection => {
    const resolved = resolveSelectedSkill(selection);
    if (!resolved) throw new Error(`Unavailable skill ${selection.id}`);
    return resolved;
  });
}

export function listSkills(context: 'chat' | 'agent' = 'agent') {
  const builtins = skills
    .filter(skill => context === 'chat' || skill.id !== 'planning')
    .map(({ id, revision, name, description }) => ({
      id,
      revision,
      name,
      description,
      source: 'built-in' as const,
    }));
  const official = listOfficialSkills().map(({ id, revision, name, description, category }) => ({
    id,
    revision,
    name,
    description,
    source: 'official' as const,
    category,
  }));
  return {
    skills: [...builtins, ...official],
    source: 'bundled' as const,
  };
}
export function readSkill(id: string, _revision?: string, resource?: string, context: 'chat' | 'agent' = 'agent') {
  if (id === 'planning' && context !== 'chat') return undefined;
  const builtin = builtinById.get(id);
  const official = builtin ? undefined : readOfficialSkillEntry(id);
  const skill = builtin ? builtin : official ? officialEntryToSkill(official) : undefined;
  const resources = builtin ? (resourcesById.get(builtin.id) ?? {}) : (official?.resources ?? {});
  if (resource !== undefined && !(resource in resources))
    return {
      error: 'skill-resource-unavailable' as const,
      instruction: `This skill has no resource "${resource.slice(0, 120)}". This is not a permission denial. Call skills.read again with one of the listed paths as resource, or without resource to read the skill itself.`,
      resources: Object.keys(resources),
    };
  if (!skill || Object.keys(resources).length === 0) return skill;
  const scriptPaths = official ? Object.keys(official.scripts).sort() : [];
  return {
    ...skill,
    resources: Object.entries(resources).map(([path, text]) => ({
      path,
      digest: createHash('sha256').update(text).digest('hex'),
    })),
    ...(scriptPaths.length
      ? { scripts: scriptPaths.map(path => ({ path, language: inferSkillScriptLanguage(path) })) }
      : {}),
    ...(resource ? { resource: { path: resource, text: resources[resource]! } } : {}),
  };
}

export function readPreloadedOfficialSkill(id: string, context: 'chat' | 'agent') {
  const resolved = readSkill(id, undefined, undefined, context);
  if (!resolved || 'error' in resolved) return undefined;
  const resources = 'resources' in resolved ? resolved.resources.map(entry => entry.path) : undefined;
  const scripts = 'scripts' in resolved ? resolved.scripts : undefined;
  return {
    id: resolved.id,
    revision: resolved.revision,
    name: resolved.name,
    description: resolved.description,
    instructions: resolved.instructions,
    ...(resources?.length ? { resources } : {}),
    ...(scripts?.length ? { scripts } : {}),
  };
}
