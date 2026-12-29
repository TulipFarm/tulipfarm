import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { productionBuildSchema } from '../packages/build-info/src/index.ts';

const [versionInput, commitInput, output] = process.argv.slice(2);
if (!output) throw new Error('Usage: node tooling/self-host-release.ts <version> <commit> <output directory>');
const { version, commit } = productionBuildSchema.parse({ app: 'web', version: versionInput, commit: commitInput });

const source = resolve(import.meta.dirname, '../self-host');
const read = (path: string) => readFileSync(join(source, path), 'utf8');
const floating = '${TULIPFARM_IMAGE_TAG:-latest}';
const compose = read('compose.yaml');
if (!compose.includes(floating)) throw new Error(`self-host/compose.yaml no longer uses ${floating}`);

const release = {
  version,
  commit,
  files: {
    'compose.yaml': compose.replaceAll(floating, `\${TULIPFARM_IMAGE_TAG:-${version}}`),
    Caddyfile: read('Caddyfile'),
    'searxng/settings.yml': read('searxng/settings.yml'),
  },
};

mkdirSync(output, { recursive: true });
for (const name of [version, 'latest']) writeFileSync(join(output, `${name}.json`), `${JSON.stringify(release)}\n`);
console.log(`Wrote release files for ${version}`);
