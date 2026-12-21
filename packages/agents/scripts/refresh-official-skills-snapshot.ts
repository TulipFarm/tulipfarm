import { writeFileSync } from 'node:fs';
import { DEFAULT_OFFICIAL_SKILLS_MANIFEST_URL, fetchVerifiedOfficialSkillsBundle } from '../src/official-skills.ts';

const manifestUrl =
  process.argv[2] ?? process.env.TULIPFARM_OFFICIAL_SKILLS_MANIFEST_URL ?? DEFAULT_OFFICIAL_SKILLS_MANIFEST_URL;
const result = await fetchVerifiedOfficialSkillsBundle({
  manifestUrl,
  allowInsecureLocalhost: manifestUrl.startsWith('http://127.0.0.1') || manifestUrl.startsWith('http://localhost'),
});
if (result.status !== 'updated') {
  throw new Error(`Expected updated bundle, got ${result.status}`);
}
const target = new URL('../skills-snapshot/bundle.json', import.meta.url);
writeFileSync(target, result.rawBytes);
console.log(
  `Updated vendored Official Skills snapshot (${result.bundle.skills.length} skills, sha256=${result.bundle.bundleSha256})`,
);
