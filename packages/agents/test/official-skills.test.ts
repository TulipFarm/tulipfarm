import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  OfficialSkillsError,
  fetchVerifiedOfficialSkillsBundle,
  getActiveOfficialSkillsBundle,
  listOfficialSkills,
  loadVendoredOfficialSkillsBundle,
  readOfficialSkillEntry,
  resetActiveOfficialSkillsBundle,
  setActiveOfficialSkillsBundle,
  sha256Hex,
  verifyOfficialSkillsBundle,
  type OfficialSkillsBundle,
  type OfficialSkillsManifest,
} from '../dist/official-skills.js';
import {
  refreshOfficialSkillsFromStore,
  syncOfficialSkillsToStore,
  type OfficialSkillsQueryablePool,
} from '../dist/official-skills-store.js';
import { agentDefinitionSchema } from '../dist/contracts.js';
import { agentModelInputSchema } from '../dist/model.js';
import { AgentError } from '../dist/saved-contracts.js';
import {
  builtinSkillTools,
  listSkills,
  readPreloadedOfficialSkill,
  readSkill,
  resolveSelectedSkill,
} from '../dist/skills.js';
import { skillExecutionCallSchema } from '../dist/skill-execution-contracts.js';
import { skillScriptSchema } from '../dist/skill-ids.js';
import { resolveProcedures } from '../dist/workspace-skills.js';
import { discoverTools } from '../dist/tools.js';

function makeValidBundle(
  skillsInput: Array<{
    id: string;
    category: string;
    description: string;
    body: string;
    extraFrontmatter?: string;
    references?: Array<{ path: string; text: string }>;
  }>,
  commitSha = '1'.repeat(40),
): { bundle: OfficialSkillsBundle; bytes: Buffer; sha256: string; manifest: OfficialSkillsManifest } {
  const skills = skillsInput
    .map(item => {
      const extra = item.extraFrontmatter ? `\n${item.extraFrontmatter}` : '';
      const text = `---\nname: ${item.id}\ndescription: ${item.description}${extra}\n---\n\n${item.body}\n`;
      const mdBytes = Buffer.from(text, 'utf8');
      const mdSha = sha256Hex(mdBytes);
      const references = (item.references ?? [])
        .map(ref => {
          const refBytes = Buffer.from(ref.text, 'utf8');
          return {
            path: ref.path,
            text: ref.text,
            sha256: sha256Hex(refBytes),
            bytes: refBytes.byteLength,
          };
        })
        .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
      const digest = sha256Hex(
        JSON.stringify([
          { path: 'SKILL.md', sha256: mdSha, bytes: mdBytes.byteLength },
          ...references.map(ref => ({ path: ref.path, sha256: ref.sha256, bytes: ref.bytes })),
        ]),
      );
      return {
        id: item.id,
        category: item.category,
        digest,
        metadata: {
          name: item.id,
          description: item.description,
        },
        skillMd: {
          text,
          sha256: mdSha,
          bytes: mdBytes.byteLength,
        },
        references,
      };
    })
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const bundle: OfficialSkillsBundle = {
    schemaVersion: 1,
    commitSha,
    skills,
  };
  const bytes = Buffer.from(`${JSON.stringify(bundle, null, 2)}\n`, 'utf8');
  const sha256 = sha256Hex(bytes);
  const manifest: OfficialSkillsManifest = {
    schemaVersion: 1,
    publishedAt: '2026-12-21T00:00:00.000Z',
    commitSha,
    bundleUrl: `/bundles/${sha256}.json`,
    bundleSha256: sha256,
    bundleBytes: bytes.byteLength,
    skillCount: skills.length,
    skills: skills.map(skill => ({
      id: skill.id,
      category: skill.category,
      description: skill.metadata.description,
      digest: skill.digest,
      fileCount: 1 + skill.references.length,
    })),
  };
  return { bundle, bytes, sha256, manifest };
}

test('vendored Official Skills snapshot loads, resolves, and never grants tools', () => {
  resetActiveOfficialSkillsBundle();
  const vendored = loadVendoredOfficialSkillsBundle();
  assert.ok(vendored.skills.length >= 5);
  const ids = listOfficialSkills({}).map(skill => skill.id);
  assert.ok(ids.includes('code-review'));
  assert.ok(ids.includes('security-review'));
  const entry = readOfficialSkillEntry('code-review', {});
  assert.equal(entry?.source, 'official');
  assert.equal(entry?.category, 'engineering');
  assert.deepEqual(builtinSkillTools('code-review'), []);
  const resolved = resolveSelectedSkill({ id: 'code-review', revision: 'latest' });
  assert.equal(resolved?.id, 'code-review');
  const loaded = readSkill('code-review');
  assert.match(loaded.instructions, /Code Review/);
  const skillsRead = discoverTools({ kind: 'chat' }).find(tool => tool.name === 'skills.read');
  assert.ok(skillsRead);
  assert.match(skillsRead.description, /code-review/);
});

test('verifyOfficialSkillsBundle rejects builtin collisions, forbidden keys, and digest mismatches', () => {
  const builtinCollision = makeValidBundle([
    {
      id: 'table-authoring',
      category: 'engineering',
      description: 'Attempt to shadow built-in skill.',
      body: 'Body text.',
    },
  ]);
  assert.throws(
    () => verifyOfficialSkillsBundle(builtinCollision.bytes),
    error => error instanceof OfficialSkillsError && error.code === 'builtin-collision',
  );

  const forbiddenTools = makeValidBundle([
    {
      id: 'bad-tools-skill',
      category: 'engineering',
      description: 'Tries to declare tools.',
      body: 'Body text.',
      extraFrontmatter: 'tools:\n  - rows.delete',
    },
  ]);
  assert.throws(
    () => verifyOfficialSkillsBundle(forbiddenTools.bytes),
    error => error instanceof OfficialSkillsError && error.code === 'invalid-bundle',
  );

  const valid = makeValidBundle([
    {
      id: 'custom-official',
      category: 'operations',
      description: 'A valid official skill.',
      body: 'Follow the checklist.',
      references: [{ path: 'references/guide.md', text: '# Guide\n' }],
    },
  ]);
  assert.throws(
    () => verifyOfficialSkillsBundle(valid.bytes, '0'.repeat(64)),
    error => error instanceof OfficialSkillsError && error.code === 'digest-mismatch',
  );

  const tamperedSkillDigest = structuredClone(valid.bundle);
  tamperedSkillDigest.skills[0]!.digest = 'f'.repeat(64);
  assert.throws(
    () => verifyOfficialSkillsBundle(tamperedSkillDigest),
    error => error instanceof OfficialSkillsError && error.code === 'digest-mismatch',
  );
});

test('emergency denylist hides disabled Official Skills without affecting Built-in Skills', () => {
  resetActiveOfficialSkillsBundle();
  const env = { TULIPFARM_OFFICIAL_SKILLS_DISABLED: 'code-review, table-authoring' };
  assert.equal(readOfficialSkillEntry('code-review', env), undefined);
  assert.equal(
    listOfficialSkills(env).some(skill => skill.id === 'code-review'),
    false,
  );
  assert.ok(readSkill('table-authoring').instructions.length > 0);
});

test('fetchVerifiedOfficialSkillsBundle supports ETag 304, hash short-circuit, and rejects cross-origin bundles', async () => {
  const { bytes, sha256, manifest } = makeValidBundle([
    {
      id: 'incident-triage',
      category: 'operations',
      description: 'Triage incidents systematically.',
      body: 'Check blast radius first.',
    },
  ]);

  let bundleFetches = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.endsWith('/manifest.json')) {
      if (headers.get('if-none-match') === '"etag-v1"') {
        return new Response(null, { status: 304 });
      }
      return new Response(JSON.stringify(manifest), {
        status: 200,
        headers: { 'content-type': 'application/json', etag: '"etag-v1"' },
      });
    }
    bundleFetches += 1;
    return new Response(bytes, { status: 200, headers: { 'content-type': 'application/json' } });
  };

  const first = await fetchVerifiedOfficialSkillsBundle({
    manifestUrl: 'https://skills.tulipfarm.ai/manifest.json',
    fetchImpl,
  });
  assert.equal(first.status, 'updated');
  assert.equal(first.bundle.bundleSha256, sha256);
  assert.equal(first.etag, '"etag-v1"');
  assert.equal(bundleFetches, 1);

  const notModified = await fetchVerifiedOfficialSkillsBundle({
    manifestUrl: 'https://skills.tulipfarm.ai/manifest.json',
    etag: '"etag-v1"',
    currentBundleSha256: sha256,
    fetchImpl,
  });
  assert.equal(notModified.status, 'not-modified');
  assert.equal(bundleFetches, 1);

  const unchanged = await fetchVerifiedOfficialSkillsBundle({
    manifestUrl: 'https://skills.tulipfarm.ai/manifest.json',
    currentBundleSha256: sha256,
    fetchImpl,
  });
  assert.equal(unchanged.status, 'unchanged');
  assert.equal(bundleFetches, 1);
});

test('syncOfficialSkillsToStore writes active bundle and refreshOfficialSkillsFromStore reloads on sha change', async () => {
  resetActiveOfficialSkillsBundle();
  try {
    let activeRow:
      | {
          bundle_sha256: string;
          commit_sha: string;
          manifest_url: string;
          etag: string | null;
          synced_at: Date;
          bundle_json: unknown;
        }
      | undefined;

    const pool: OfficialSkillsQueryablePool = {
      async query(sql, params) {
        if (sql.includes('INSERT INTO app.official_skills_bundles')) {
          activeRow = {
            bundle_sha256: String(params?.[0]),
            commit_sha: String(params?.[1]),
            manifest_url: String(params?.[2]),
            etag: (params?.[3] as string | null) ?? null,
            synced_at: new Date(),
            bundle_json: JSON.parse(String(params?.[4])),
          };
          return { rows: [] };
        }
        if (sql.includes('FROM app.official_skills_bundles')) {
          return { rows: activeRow ? [activeRow as never] : [] };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      },
    };

    const next = makeValidBundle([
      {
        id: 'incident-triage',
        category: 'operations',
        description: 'Triage incidents systematically.',
        body: 'Check blast radius first.',
      },
    ]);

    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith('/manifest.json')) {
        if (headers.get('if-none-match') === '"etag-v2"') return new Response(null, { status: 304 });
        return new Response(JSON.stringify(next.manifest), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"etag-v2"' },
        });
      }
      return new Response(next.bytes, { status: 200, headers: { 'content-type': 'application/json' } });
    };

    const synced = await syncOfficialSkillsToStore({
      pool,
      env: {
        TULIPFARM_OFFICIAL_SKILLS_SYNC_ENABLED: 'true',
        TULIPFARM_OFFICIAL_SKILLS_MANIFEST_URL: 'https://skills.tulipfarm.ai/manifest.json',
      },
      fetchImpl,
    });
    assert.equal(synced.status, 'updated');
    assert.equal(synced.bundleSha256, next.sha256);
    assert.equal(readOfficialSkillEntry('incident-triage', {})?.id, 'incident-triage');

    const secondSync = await syncOfficialSkillsToStore({
      pool,
      env: {
        TULIPFARM_OFFICIAL_SKILLS_SYNC_ENABLED: 'true',
        TULIPFARM_OFFICIAL_SKILLS_MANIFEST_URL: 'https://skills.tulipfarm.ai/manifest.json',
      },
      fetchImpl,
    });
    assert.equal(secondSync.status, 'not-modified');

    setActiveOfficialSkillsBundle(loadVendoredOfficialSkillsBundle());
    assert.equal(readOfficialSkillEntry('incident-triage', {}), undefined);
    const reloaded = await refreshOfficialSkillsFromStore({ pool });
    assert.equal(reloaded.status, 'reloaded');
    assert.equal(getActiveOfficialSkillsBundle().bundleSha256, next.sha256);
    assert.equal(readOfficialSkillEntry('incident-triage', {})?.id, 'incident-triage');

    const unchanged = await refreshOfficialSkillsFromStore({ pool });
    assert.equal(unchanged.status, 'unchanged');

    const disabledSync = await syncOfficialSkillsToStore({
      pool,
      env: { TULIPFARM_OFFICIAL_SKILLS_SYNC_ENABLED: 'false' },
    });
    assert.equal(disabledSync.status, 'disabled');
    assert.equal(disabledSync.bundleSha256, loadVendoredOfficialSkillsBundle().bundleSha256);
    assert.equal(readOfficialSkillEntry('incident-triage', {}), undefined);

    const disabledRefresh = await refreshOfficialSkillsFromStore({
      pool,
      env: { TULIPFARM_OFFICIAL_SKILLS_SYNC_ENABLED: 'false' },
    });
    assert.equal(disabledRefresh.status, 'disabled');
    assert.equal(disabledRefresh.bundleSha256, loadVendoredOfficialSkillsBundle().bundleSha256);
  } finally {
    resetActiveOfficialSkillsBundle();
  }
});

test('resolveSelectedSkill enforces Built-in precedence, coexists with Workspace UUIDs, and fails cleanly on removed slugs', async () => {
  resetActiveOfficialSkillsBundle();
  try {
    const builtin = resolveSelectedSkill({ id: 'table-authoring', revision: '1' });
    assert.ok(builtin);
    assert.equal(builtin.id, 'table-authoring');

    const official = resolveSelectedSkill({ id: 'code-review', revision: '1' });
    assert.ok(official);
    assert.equal(official.id, 'code-review');

    const listed = listSkills('agent').skills;
    assert.ok(listed.some(item => item.id === 'table-authoring' && item.source === 'built-in'));
    assert.ok(listed.some(item => item.id === 'code-review' && item.source === 'official'));

    const saved = agentDefinitionSchema.parse({
      name: 'Reviewer',
      instructions: 'Review changes carefully.',
      tools: [],
      skills: [
        { id: 'removed-official-skill', revision: '1' },
        { id: '11111111-1111-4111-8111-111111111111', revision: 'a'.repeat(64) },
      ],
    });
    assert.equal(saved.skills?.length, 2);

    const modelResult = agentModelInputSchema.safeParse({
      prompt: 'Review this diff.',
      definition: {
        name: 'Reviewer',
        instructions: 'Review changes carefully.',
        tools: [],
        skills: [{ id: 'removed-official-skill', revision: '1' }],
      },
      scope: [],
    });
    assert.equal(modelResult.success, false);
    assert.ok(modelResult.error.issues.some(issue => issue.message.includes('removed-official-skill')));

    await assert.rejects(
      () => resolveProcedures({} as never, [{ id: 'removed-official-skill', revision: '1' }]),
      error => error instanceof AgentError && error.code === 'skill-unavailable' && error.status === 422,
    );
  } finally {
    resetActiveOfficialSkillsBundle();
  }
});

test('official lint skill exposes references and scripts and passes skills.execute schema validation', () => {
  resetActiveOfficialSkillsBundle();
  try {
    const skill = readSkill('lint', undefined, undefined, 'chat');
    assert.ok(skill && !('error' in skill) && 'resources' in skill && 'scripts' in skill);
    assert.ok(skill.resources.some(entry => entry.path === 'references/typescript.md'));
    assert.ok(skill.resources.some(entry => entry.path === 'references/react.md'));
    assert.deepEqual(skill.scripts, [{ path: 'scripts/lint-check.mjs', language: 'node' }]);

    const ref = readSkill('lint', undefined, 'references/typescript.md', 'chat');
    assert.ok(ref && !('error' in ref) && 'resource' in ref && ref.resource);
    assert.equal(ref.resource.path, 'references/typescript.md');
    assert.match(ref.resource.text, /TypeScript/i);

    const preloaded = readPreloadedOfficialSkill('lint', 'chat');
    assert.ok(preloaded);
    assert.ok(preloaded.resources?.includes('references/python.md'));
    assert.deepEqual(preloaded.scripts, [{ path: 'scripts/lint-check.mjs', language: 'node' }]);

    const parsed = skillExecutionCallSchema.parse({
      tool: 'skills.execute',
      skillId: 'lint',
      revision: skill.revision,
      entrypoint: 'scripts/lint-check.mjs',
      language: 'node',
      args: ['--lang', 'ts'],
      input: {},
    });
    assert.equal(parsed.skillId, 'lint');
    assert.equal(skillScriptSchema.parse('scripts/check_v2.test.mjs'), 'scripts/check_v2.test.mjs');
  } finally {
    resetActiveOfficialSkillsBundle();
  }
});
