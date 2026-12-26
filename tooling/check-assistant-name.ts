import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const allowed = [
  /^apps\/web\/src\/features\/chat\/bud\.tsx$/,
  /mock/,
  /^apps\/web\/src\/.*hello-(?:sidebar|onboarding-agent)\.tsx?$/,
  /onboarding-helper\.ts$/,
  /^apps\/api\/src\/(?:bud|recommendations|hello-onboarding-agent)\.ts$/,
  /^packages\/conversations\/src\/(?:bud-contracts|assistant-name-copy)\.ts$/,
];
const internal = /^\s*import\b.*|^\s*\}\s*from\b.*|<\/?Bud\b|\btags: \['Bud'\]/g;

const problems = globSync('{apps,packages}/*/src/**/*.{ts,tsx}', { cwd: root })
  .filter(path => !allowed.some(pattern => pattern.test(path)))
  .flatMap(path =>
    readFileSync(join(root, path), 'utf8')
      .split('\n')
      .flatMap((line, index) =>
        /\bBud\b/.test(line.replace(internal, '')) ? [`${path}:${index + 1}: ${line.trim()}`] : [],
      ),
  );

if (problems.length) {
  console.error(
    `People choose their assistant's name. Use useAssistantName(), readAssistantName() or say "your assistant" instead of "Bud":\n${problems.join('\n')}`,
  );
  process.exitCode = 1;
}
