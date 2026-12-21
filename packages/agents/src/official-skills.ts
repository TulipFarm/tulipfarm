import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { parseDocument } from 'yaml';
import { z } from 'zod';
import {
  builtinSkillIdSchema,
  builtinSkillRevision,
  skillIdSchema,
  skillReferenceSchema,
  skillScriptSchema,
} from './skill-ids.ts';

export const DEFAULT_OFFICIAL_SKILLS_MANIFEST_URL = 'https://skills.tulipfarm.ai/manifest.json';
export const DEFAULT_OFFICIAL_SKILLS_SYNC_INTERVAL_SECONDS = 900;
const MIN_SYNC_INTERVAL_SECONDS = 60;
const MAX_SYNC_INTERVAL_SECONDS = 86_400;
const DEFAULT_MAX_BUNDLE_BYTES = 8 * 1024 * 1024;
const DEFAULT_FETCH_TIMEOUT_MS = 15_000;
const MAX_FILE_BYTES = 64 * 1024;
const MAX_SKILL_LINES = 500;
const MAX_BODY_CHARS = 32_000;

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/);
const categorySchema = z
  .string()
  .min(1)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const builtinIds = new Set<string>(builtinSkillIdSchema.options);

const frontmatterSchema = z
  .object({
    name: skillIdSchema,
    description: z.string().trim().min(1).max(1024),
    license: z.string().trim().min(1).max(128).optional(),
    compatibility: z.string().trim().min(1).max(500).optional(),
    metadata: z.record(z.string(), z.string()).optional(),
    'allowed-tools': z.string().trim().min(1).max(1024).optional(),
  })
  .strict();

export const officialSkillReferenceSchema = z.strictObject({
  path: skillReferenceSchema,
  text: z.string(),
  sha256: sha256HexSchema,
  bytes: z.number().int().min(0).max(1_048_576),
});

export const officialSkillScriptSchema = z.strictObject({
  path: skillScriptSchema,
  text: z.string(),
  sha256: sha256HexSchema,
  bytes: z
    .number()
    .int()
    .min(0)
    .max(256 * 1024),
});

export const officialSkillMetadataSchema = z.strictObject({
  name: skillIdSchema,
  description: z.string().trim().min(1).max(1024),
  license: z.string().max(4096).optional(),
  compatibility: z.string().max(500).optional(),
  metadata: z.record(z.string().max(120), z.string().max(4096)).optional(),
  'allowed-tools': z.string().max(4096).optional(),
});

export const officialSkillEntrySchema = z.strictObject({
  id: skillIdSchema,
  category: categorySchema,
  digest: sha256HexSchema,
  metadata: officialSkillMetadataSchema,
  skillMd: z.strictObject({
    text: z.string(),
    sha256: sha256HexSchema,
    bytes: z.number().int().positive().max(MAX_FILE_BYTES),
  }),
  references: z.array(officialSkillReferenceSchema),
  scripts: z.array(officialSkillScriptSchema).optional(),
});

export const officialSkillsBundleSchema = z.strictObject({
  schemaVersion: z.literal(1),
  commitSha: z.string().regex(/^[a-f0-9]{40}$/),
  skills: z.array(officialSkillEntrySchema),
});

export const officialSkillsManifestSkillSchema = z.strictObject({
  id: skillIdSchema,
  category: categorySchema,
  description: z.string().trim().min(1).max(1024),
  digest: sha256HexSchema,
  fileCount: z.number().int().min(1),
});

export const officialSkillsManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  publishedAt: z.iso.datetime(),
  commitSha: z.string().regex(/^[a-f0-9]{40}$/),
  bundleUrl: z.string().regex(/^\/bundles\/[a-f0-9]{64}\.json$/),
  bundleSha256: sha256HexSchema,
  bundleBytes: z.number().int().min(1),
  skillCount: z.number().int().nonnegative(),
  skills: z.array(officialSkillsManifestSkillSchema),
});

export type OfficialSkillsBundle = z.infer<typeof officialSkillsBundleSchema>;
export type OfficialSkillsManifest = z.infer<typeof officialSkillsManifestSchema>;
export type OfficialSkillEntry = z.infer<typeof officialSkillEntrySchema>;

export interface LoadedOfficialSkill {
  id: string;
  revision: typeof builtinSkillRevision;
  name: string;
  description: string;
  instructions: string;
  skillMdText: string;
  category: string;
  source: 'official';
  digest: string;
  resources: Record<string, string>;
  scripts: Record<string, string>;
}

export interface VerifiedOfficialSkillsBundle {
  bundleSha256: string;
  commitSha: string;
  raw: OfficialSkillsBundle;
  skills: readonly LoadedOfficialSkill[];
  byId: ReadonlyMap<string, LoadedOfficialSkill>;
}

export interface OfficialSkillsConfig {
  syncEnabled: boolean;
  manifestUrl: string;
  syncIntervalSeconds: number;
  disabledSlugs: ReadonlySet<string>;
}

export class OfficialSkillsError extends Error {
  readonly code:
    | 'invalid-url'
    | 'fetch-failed'
    | 'payload-too-large'
    | 'invalid-manifest'
    | 'invalid-bundle'
    | 'digest-mismatch'
    | 'builtin-collision';
  constructor(code: OfficialSkillsError['code'], message: string) {
    super(message);
    this.code = code;
  }
}

export function sha256Hex(input: string | Uint8Array): string {
  return createHash('sha256').update(input).digest('hex');
}

export function formatOfficialSkillDisplayName(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part, index) => (index === 0 ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(' ');
}

export function officialSkillsConfig(env: NodeJS.ProcessEnv = process.env): OfficialSkillsConfig {
  const syncRaw = env.TULIPFARM_OFFICIAL_SKILLS_SYNC_ENABLED?.trim().toLowerCase();
  const syncEnabled = syncRaw === undefined || syncRaw === '' ? true : syncRaw !== 'false' && syncRaw !== '0';
  const manifestUrl = env.TULIPFARM_OFFICIAL_SKILLS_MANIFEST_URL?.trim() || DEFAULT_OFFICIAL_SKILLS_MANIFEST_URL;
  const intervalRaw = env.TULIPFARM_OFFICIAL_SKILLS_SYNC_INTERVAL_SECONDS?.trim();
  let syncIntervalSeconds = DEFAULT_OFFICIAL_SKILLS_SYNC_INTERVAL_SECONDS;
  if (intervalRaw) {
    const parsed = Number(intervalRaw);
    if (Number.isFinite(parsed) && Number.isInteger(parsed)) {
      syncIntervalSeconds = Math.min(MAX_SYNC_INTERVAL_SECONDS, Math.max(MIN_SYNC_INTERVAL_SECONDS, parsed));
    }
  }
  const disabledRaw = env.TULIPFARM_OFFICIAL_SKILLS_DISABLED?.trim() ?? '';
  const disabledSlugs = new Set(
    disabledRaw
      .split(',')
      .map(item => item.trim().toLowerCase())
      .filter(item => skillIdSchema.safeParse(item).success),
  );
  return { syncEnabled, manifestUrl, syncIntervalSeconds, disabledSlugs };
}

function parseOfficialSkillMarkdown(content: string, expectedSlug: string) {
  const byteLength = Buffer.byteLength(content, 'utf8');
  if (byteLength > MAX_FILE_BYTES) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: SKILL.md exceeds ${MAX_FILE_BYTES} bytes`);
  }
  const lineCount = content.split(/\r?\n/).length;
  if (lineCount > MAX_SKILL_LINES) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: SKILL.md exceeds ${MAX_SKILL_LINES} lines`);
  }
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(content);
  if (!match) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: missing YAML frontmatter`);
  }
  const doc = parseDocument(match[1]!, { uniqueKeys: true, version: '1.2', schema: 'core', strict: true });
  if (doc.errors.length || doc.warnings.length) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: invalid YAML 1.2 frontmatter`);
  }
  let raw: unknown;
  try {
    raw = doc.toJS({ maxAliasCount: 0 });
  } catch {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: YAML aliases are not allowed`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: frontmatter must be a mapping`);
  }
  const record = raw as Record<string, unknown>;
  if ('tools' in record) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: forbidden frontmatter key "tools"`);
  }
  if ('title' in record) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: forbidden frontmatter key "title"`);
  }
  const parsed = frontmatterSchema.safeParse(record);
  if (!parsed.success) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: invalid frontmatter fields`);
  }
  if (parsed.data.name !== expectedSlug) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: frontmatter name does not match slug`);
  }
  const instructions = match[2]!.trim();
  if (!instructions || instructions.length > MAX_BODY_CHARS || instructions.includes('\0')) {
    throw new OfficialSkillsError('invalid-bundle', `${expectedSlug}: invalid SKILL.md body`);
  }
  return { frontmatter: parsed.data, instructions };
}

export function verifyOfficialSkillsBundle(
  input: Uint8Array | string | unknown,
  expectedBundleSha256?: string,
): VerifiedOfficialSkillsBundle {
  let rawBytes: Uint8Array | undefined;
  let parsedJson: unknown;
  if (typeof input === 'string') {
    rawBytes = Buffer.from(input, 'utf8');
    try {
      parsedJson = JSON.parse(input);
    } catch {
      throw new OfficialSkillsError('invalid-bundle', 'Bundle is not valid JSON');
    }
  } else if (input instanceof Uint8Array) {
    rawBytes = input;
    try {
      parsedJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input));
    } catch {
      throw new OfficialSkillsError('invalid-bundle', 'Bundle is not valid UTF-8 JSON');
    }
  } else {
    parsedJson = input;
    rawBytes = Buffer.from(JSON.stringify(input), 'utf8');
  }
  const bundleSha256 = sha256Hex(rawBytes);
  if (expectedBundleSha256 && bundleSha256 !== expectedBundleSha256) {
    throw new OfficialSkillsError(
      'digest-mismatch',
      `Bundle SHA-256 mismatch: expected ${expectedBundleSha256}, got ${bundleSha256}`,
    );
  }
  const parsed = officialSkillsBundleSchema.safeParse(parsedJson);
  if (!parsed.success) {
    throw new OfficialSkillsError('invalid-bundle', `Invalid bundle schema: ${parsed.error.issues[0]?.message ?? ''}`);
  }
  const bundle = parsed.data;
  const seen = new Set<string>();
  const skills: LoadedOfficialSkill[] = [];
  const byId = new Map<string, LoadedOfficialSkill>();
  for (const entry of bundle.skills) {
    if (builtinIds.has(entry.id)) {
      throw new OfficialSkillsError('builtin-collision', `Official skill "${entry.id}" collides with Built-in Skill`);
    }
    if (seen.has(entry.id)) {
      throw new OfficialSkillsError('invalid-bundle', `Duplicate official skill slug "${entry.id}"`);
    }
    seen.add(entry.id);
    const skillMdBytes = Buffer.from(entry.skillMd.text, 'utf8');
    if (skillMdBytes.byteLength !== entry.skillMd.bytes) {
      throw new OfficialSkillsError('digest-mismatch', `${entry.id}: SKILL.md size mismatch`);
    }
    if (sha256Hex(skillMdBytes) !== entry.skillMd.sha256) {
      throw new OfficialSkillsError('digest-mismatch', `${entry.id}: SKILL.md SHA-256 mismatch`);
    }
    const { frontmatter, instructions } = parseOfficialSkillMarkdown(entry.skillMd.text, entry.id);
    if (frontmatter.description !== entry.metadata.description || frontmatter.name !== entry.metadata.name) {
      throw new OfficialSkillsError('invalid-bundle', `${entry.id}: metadata mismatch`);
    }
    const resources: Record<string, string> = {};
    const scripts: Record<string, string> = {};
    const digestFiles: Array<{ path: string; sha256: string; bytes: number }> = [];
    for (const ref of entry.references) {
      if (ref.path in resources) {
        throw new OfficialSkillsError('invalid-bundle', `${entry.id}: duplicate reference ${ref.path}`);
      }
      const refBytes = Buffer.from(ref.text, 'utf8');
      if (refBytes.byteLength !== ref.bytes) {
        throw new OfficialSkillsError('digest-mismatch', `${entry.id}: reference ${ref.path} size mismatch`);
      }
      if (sha256Hex(refBytes) !== ref.sha256) {
        throw new OfficialSkillsError('digest-mismatch', `${entry.id}: reference ${ref.path} SHA-256 mismatch`);
      }
      if (ref.text.includes('\0')) {
        throw new OfficialSkillsError('invalid-bundle', `${entry.id}: reference ${ref.path} contains NUL byte`);
      }
      resources[ref.path] = ref.text;
      digestFiles.push({ path: ref.path, sha256: ref.sha256, bytes: ref.bytes });
    }
    for (const script of entry.scripts ?? []) {
      if (script.path in scripts || script.path in resources) {
        throw new OfficialSkillsError('invalid-bundle', `${entry.id}: duplicate script ${script.path}`);
      }
      const scriptBytes = Buffer.from(script.text, 'utf8');
      if (scriptBytes.byteLength !== script.bytes) {
        throw new OfficialSkillsError('digest-mismatch', `${entry.id}: script ${script.path} size mismatch`);
      }
      if (sha256Hex(scriptBytes) !== script.sha256) {
        throw new OfficialSkillsError('digest-mismatch', `${entry.id}: script ${script.path} SHA-256 mismatch`);
      }
      if (script.text.includes('\0')) {
        throw new OfficialSkillsError('invalid-bundle', `${entry.id}: script ${script.path} contains NUL byte`);
      }
      scripts[script.path] = script.text;
      resources[script.path] = script.text;
      digestFiles.push({ path: script.path, sha256: script.sha256, bytes: script.bytes });
    }
    digestFiles.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const expectedDigest = sha256Hex(
      JSON.stringify([{ path: 'SKILL.md', sha256: entry.skillMd.sha256, bytes: entry.skillMd.bytes }, ...digestFiles]),
    );
    if (entry.digest !== expectedDigest) {
      throw new OfficialSkillsError('digest-mismatch', `${entry.id}: skill digest mismatch`);
    }
    const loaded: LoadedOfficialSkill = {
      id: entry.id,
      revision: builtinSkillRevision,
      name: formatOfficialSkillDisplayName(entry.id),
      description: frontmatter.description,
      instructions,
      skillMdText: entry.skillMd.text,
      category: entry.category,
      source: 'official',
      digest: entry.digest,
      resources,
      scripts,
    };
    skills.push(loaded);
    byId.set(loaded.id, loaded);
  }
  skills.sort((a, b) => a.id.localeCompare(b.id));
  return {
    bundleSha256,
    commitSha: bundle.commitSha,
    raw: bundle,
    skills,
    byId,
  };
}

let cachedVendoredBundle: VerifiedOfficialSkillsBundle | undefined;

export function loadVendoredOfficialSkillsBundle(): VerifiedOfficialSkillsBundle {
  if (!cachedVendoredBundle) {
    const bytes = readFileSync(new URL('../skills-snapshot/bundle.json', import.meta.url));
    cachedVendoredBundle = verifyOfficialSkillsBundle(bytes);
  }
  return cachedVendoredBundle;
}

let activeBundle: VerifiedOfficialSkillsBundle | undefined;

export function getActiveOfficialSkillsBundle(): VerifiedOfficialSkillsBundle {
  return activeBundle ?? loadVendoredOfficialSkillsBundle();
}

export function setActiveOfficialSkillsBundle(bundle: VerifiedOfficialSkillsBundle): void {
  activeBundle = bundle;
}

export function resetActiveOfficialSkillsBundle(): void {
  activeBundle = undefined;
}

export function listOfficialSkills(env: NodeJS.ProcessEnv = process.env): LoadedOfficialSkill[] {
  const { disabledSlugs } = officialSkillsConfig(env);
  return getActiveOfficialSkillsBundle().skills.filter(
    skill => !builtinIds.has(skill.id) && !disabledSlugs.has(skill.id),
  );
}

export function readOfficialSkillEntry(
  id: string,
  env: NodeJS.ProcessEnv = process.env,
): LoadedOfficialSkill | undefined {
  if (builtinIds.has(id)) return undefined;
  const { disabledSlugs } = officialSkillsConfig(env);
  if (disabledSlugs.has(id)) return undefined;
  return getActiveOfficialSkillsBundle().byId.get(id);
}

function assertAllowedUrl(rawUrl: string, allowInsecureLocalhost: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new OfficialSkillsError('invalid-url', `Invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol === 'https:') return parsed;
  if (
    allowInsecureLocalhost &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  ) {
    return parsed;
  }
  throw new OfficialSkillsError('invalid-url', `Official skills URL must use https: ${rawUrl}`);
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array> {
  const contentLength = response.headers.get('content-length');
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new OfficialSkillsError('payload-too-large', `Response exceeds ${maxBytes} bytes`);
  }
  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) {
      throw new OfficialSkillsError('payload-too-large', `Response exceeds ${maxBytes} bytes`);
    }
    return buffer;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw new OfficialSkillsError('payload-too-large', `Response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const result = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return result;
}

export type FetchOfficialSkillsResult =
  | { status: 'not-modified' }
  | { status: 'unchanged'; bundleSha256: string; etag: string | null }
  | {
      status: 'updated';
      bundle: VerifiedOfficialSkillsBundle;
      rawBytes: Uint8Array;
      etag: string | null;
      manifest: OfficialSkillsManifest;
    };

export async function fetchVerifiedOfficialSkillsBundle(options: {
  manifestUrl?: string;
  currentBundleSha256?: string | null;
  etag?: string | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
  allowInsecureLocalhost?: boolean;
  signal?: AbortSignal;
}): Promise<FetchOfficialSkillsResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BUNDLE_BYTES;
  const allowInsecureLocalhost = options.allowInsecureLocalhost ?? false;
  const manifestUrl = assertAllowedUrl(
    options.manifestUrl ?? DEFAULT_OFFICIAL_SKILLS_MANIFEST_URL,
    allowInsecureLocalhost,
  );
  const requestSignal = () =>
    options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const headers: Record<string, string> = { accept: 'application/json' };
  if (options.etag) headers['if-none-match'] = options.etag;
  const manifestResponse = await fetchImpl(manifestUrl, {
    headers,
    signal: requestSignal(),
  });
  if (manifestResponse.status === 304) {
    return { status: 'not-modified' };
  }
  if (!manifestResponse.ok) {
    throw new OfficialSkillsError('fetch-failed', `Manifest fetch failed with HTTP ${manifestResponse.status}`);
  }
  const nextEtag = manifestResponse.headers.get('etag');
  const manifestBytes = await readBoundedBytes(manifestResponse, 256 * 1024);
  let manifestJson: unknown;
  try {
    manifestJson = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes));
  } catch {
    throw new OfficialSkillsError('invalid-manifest', 'Manifest response is not valid JSON');
  }
  const manifestParsed = officialSkillsManifestSchema.safeParse(manifestJson);
  if (!manifestParsed.success) {
    throw new OfficialSkillsError('invalid-manifest', 'Manifest schema validation failed');
  }
  const manifest = manifestParsed.data;
  if (options.currentBundleSha256 && manifest.bundleSha256 === options.currentBundleSha256) {
    return { status: 'unchanged', bundleSha256: manifest.bundleSha256, etag: nextEtag };
  }
  const bundleUrl = assertAllowedUrl(new URL(manifest.bundleUrl, manifestUrl).toString(), allowInsecureLocalhost);
  if (bundleUrl.origin !== manifestUrl.origin) {
    throw new OfficialSkillsError('invalid-manifest', 'bundleUrl must stay on the manifest origin');
  }
  const bundleResponse = await fetchImpl(bundleUrl, {
    headers: { accept: 'application/json' },
    signal: requestSignal(),
  });
  if (!bundleResponse.ok) {
    throw new OfficialSkillsError('fetch-failed', `Bundle fetch failed with HTTP ${bundleResponse.status}`);
  }
  const rawBytes = await readBoundedBytes(bundleResponse, maxBytes);
  const bundle = verifyOfficialSkillsBundle(rawBytes, manifest.bundleSha256);
  if (bundle.skills.length !== manifest.skillCount) {
    throw new OfficialSkillsError(
      'invalid-bundle',
      `Manifest skillCount (${manifest.skillCount}) does not match bundle (${bundle.skills.length})`,
    );
  }
  if (bundle.commitSha !== manifest.commitSha) {
    throw new OfficialSkillsError('invalid-bundle', 'Manifest commitSha does not match bundle commitSha');
  }
  return { status: 'updated', bundle, rawBytes, etag: nextEtag, manifest };
}
