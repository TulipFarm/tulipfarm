const internalPackages = /^(apps\/dev-seed|packages\/(evals|typescript-config))\//;
const testFile = /(^|\/)(tests?|__tests__|fixtures)\/|\.(test|integration|browser)\.[a-z]+$/;
const manifest = /(^|\/)(package\.json|Cargo\.toml|tsconfig[^/]*\.json|LATEST)$/;
const paragraphEnd = /^\s*$|^\s*(#{1,6}\s|[-*]\s|```|~~~)/;
export const bareNone = /^(none|no|nothing|n\/a)\W*$/i;

export function isProductFile(file: string): boolean {
  if (!/^(apps|packages|crates|self-host)\//.test(file)) return false;
  if (internalPackages.test(file) || testFile.test(file) || manifest.test(file)) return false;
  return !file.endsWith('.md') || file.includes('/skills/');
}

export const docsLines = (body: string) => labelledLines('docs', body);

export function labelledLines(label: 'docs' | 'evals', body: string): string[] {
  const prefix = new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*)?${label}:(?:\\*\\*)?(?:\\s+|$)`, 'i');
  const lines = body
    .replace(/\r\n?/g, '\n')
    .replace(/<!--[\s\S]*?(-->|$)/g, '')
    .replace(/^ {0,3}(```|~~~)[\s\S]*?(^ {0,3}\1|$(?![\s\S]))/gm, '')
    .split('\n');
  const found: string[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (!prefix.test(lines[index])) continue;
    const text = [lines[index].replace(prefix, '').trim()];
    while (index + 1 < lines.length && !paragraphEnd.test(lines[index + 1]) && !prefix.test(lines[index + 1]))
      text.push(lines[++index].trim());
    const joined = text.filter(Boolean).join(' ');
    if (joined) found.push(joined);
  }
  return found;
}

export function docsLineProblem(files: readonly string[], body: string | null): string | undefined {
  const product = files.filter(isProductFile);
  if (!product.length) return undefined;
  const lines = docsLines(body ?? '');
  if (!lines.length)
    return [
      'This pull request changes product code, but its description has no docs line. Add one of these to the description:',
      '',
      '  Docs: <what people will notice, in one or two sentences>',
      '  Docs: none, <why nobody will notice>',
      '',
      `Product files changed: ${product.slice(0, 5).join(', ')}${product.length > 5 ? ` and ${product.length - 5} more` : ''}`,
    ].join('\n');
  if (lines.every(line => bareNone.test(line)))
    return 'The docs line says none without a reason. Write "Docs: none, <why nobody will notice>".';
  return undefined;
}

async function github<T>(path: string): Promise<T> {
  const response = await fetch(`https://api.github.com/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
    headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${process.env.GH_TOKEN}` },
  });
  if (!response.ok) throw new Error(`GitHub returned ${response.status} for ${path}`);
  return (await response.json()) as T;
}

export async function readPullRequest(number: string | undefined) {
  if (!/^\d+$/.test(number ?? '')) throw new Error('Give a pull request number');
  const { body } = await github<{ body: string | null }>(`pulls/${number}`);
  const files: string[] = [];
  for (let page = 1; ; page++) {
    const batch = await github<{ filename: string }[]>(`pulls/${number}/files?per_page=100&page=${page}`);
    files.push(...batch.map(file => file.filename));
    if (batch.length < 100) break;
  }
  return { body, files };
}

if (import.meta.main) {
  const { body, files } = await readPullRequest(process.argv[2]);
  const problem = docsLineProblem(files, body);
  if (problem) {
    process.stderr.write(`${problem}\n`);
    process.exitCode = 1;
  } else process.stdout.write('The docs line is in place, or no product code changed.\n');
}
