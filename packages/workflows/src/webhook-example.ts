import type { Definition, Trigger } from './contracts.ts';

type WebhookPayload = Extract<Trigger, { kind: 'webhook' }>['payload'];
type Example = { [name: string]: Example | string };

function inputPaths(node: unknown): string[][] {
  if (Array.isArray(node)) return node.flatMap(inputPaths);
  if (node === null || typeof node !== 'object') return [];
  const { kind, path } = node as { kind?: unknown; path?: unknown };
  if (kind === 'literal') return [];
  if (kind === 'input' && Array.isArray(path)) return path.length ? [path.map(String)] : [];
  return Object.values(node).flatMap(inputPaths);
}

function fill(paths: string[][], leaf: (path: string[]) => string, parent: string[] = []): Example {
  return Object.fromEntries(
    [...new Set(paths.map(path => path[0]!))].map(name => {
      const at = [...parent, name];
      const nested = paths.filter(path => path[0] === name && path.length > 1).map(path => path.slice(1));
      return [name, nested.length ? fill(nested, leaf, at) : leaf(at)];
    }),
  );
}

const startsWith = (path: string[], prefix: string[]) => prefix.every((part, index) => path[index] === part);

export function webhookExample(payload: WebhookPayload, steps: Definition['steps'], requestId: string) {
  const read = inputPaths(steps);
  const copies = !!payload?.headers?.length;
  const under = (root: string) => read.filter(path => path[0] === root && path.length > 1).map(path => path.slice(1));
  const identifier = payload?.dedupe.source === 'body' ? payload.dedupe.path : null;
  const paths = (copies ? under('body') : read).filter(path => !identifier || !startsWith(path, identifier));
  const sample = (path: string[]) =>
    identifier && path.length === identifier.length && startsWith(path, identifier)
      ? requestId
      : `Sample ${path.at(-1)}`;
  return {
    fields: fill(identifier ? [...paths, identifier] : paths, sample),
    headers: Object.fromEntries((copies ? under('headers') : []).map(([name]) => [name!, `Sample ${name}`])),
  };
}
