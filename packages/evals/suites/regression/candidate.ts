import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const packages = new URL('../../../', import.meta.url);
const waiting = new Set<string>();

export function applyEdits(source, edits, name) {
  return edits.reduce((text, { from, to }) => {
    const found = text.split(from).length - 1;
    if (found !== 1)
      throw new Error(`The candidate text for ${name} appears ${found} times in the live file, not once`);
    return text.replace(from, () => to);
  }, source);
}

export async function useCandidate(path) {
  const { default: changes } = await import(pathToFileURL(path).href);
  const edits = new Map(
    changes.map(change => {
      const url = new URL(change.file, packages);
      applyEdits(readFileSync(fileURLToPath(url), 'utf8'), change.edits, change.file);
      return [url.href, change];
    }),
  );
  for (const url of edits.keys()) waiting.add(url);
  registerHooks({
    load(url, context, nextLoad) {
      const loaded = nextLoad(url, context);
      const change = edits.get(url);
      if (!change) return loaded;
      const source = applyEdits(String(loaded.source), change.edits, change.file);
      waiting.delete(url);
      return { ...loaded, source };
    },
  });
}

export function requireCandidate() {
  if (waiting.size)
    throw new Error(
      `The candidate text was not applied to ${[...waiting].join(', ')}. Start with node --import ./suites/regression/candidate.ts suites/run.ts`,
    );
}

if (process.env.EVALS_CANDIDATE) await useCandidate(process.env.EVALS_CANDIDATE);
