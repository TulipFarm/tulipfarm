import { globSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const allowed = [
  /^apps\/web\/src\/features\/chat\/bud\.tsx$/,
  /mock/,
  /^apps\/web\/src\/.*hello-(?:sidebar|onboarding-agent)\.tsx?$/,
  /onboarding-helper\.ts$/,
];
const component = /^\s*import\b.*|^\s*\}\s*from\b.*|<\/?Bud\b/g;

const problems = globSync('apps/web/src/**/*.{ts,tsx}', { cwd: root })
  .filter(path => !allowed.some(pattern => pattern.test(path)))
  .flatMap(path =>
    readFileSync(join(root, path), 'utf8')
      .split('\n')
      .flatMap((line, index) =>
        /\bBud\b/.test(line.replace(component, '')) ? [`${path}:${index + 1}: ${line.trim()}`] : [],
      ),
  );

if (problems.length) {
  console.error(
    `People choose their assistant's name. Use useAssistantName() or say "your assistant" instead of "Bud":\n${problems.join('\n')}`,
  );
  process.exitCode = 1;
}
