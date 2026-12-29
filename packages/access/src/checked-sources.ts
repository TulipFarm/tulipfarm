import { SourceAuthorizationUnavailable, type AuthorizationTransaction } from './index.ts';

const checkedSources = new WeakMap<object, Map<string, Promise<unknown>>>();

const checkerIds = new WeakMap<object, number>();
let lastCheckerId = 0;

function checkerId(checker: object) {
  const id = checkerIds.get(checker) ?? ++lastCheckerId;
  checkerIds.set(checker, id);
  return id;
}

export function checkersOf(tx: AuthorizationTransaction) {
  return Object.entries(tx).flatMap(([name, value]) =>
    typeof value === 'function' ? [[name, checkerId(value)] as const] : [],
  );
}

export async function withCheckedSources<T>(
  tx: Pick<AuthorizationTransaction, 'client'>,
  operation: () => Promise<T>,
): Promise<T> {
  if (checkedSources.has(tx.client)) return operation();
  checkedSources.set(tx.client, new Map());
  try {
    return await operation();
  } finally {
    checkedSources.delete(tx.client);
  }
}

export function wasChecked(tx: AuthorizationTransaction, key: readonly unknown[]) {
  return !!checkedSources.get(tx.client)?.has(JSON.stringify(key));
}

export function markChecked(tx: AuthorizationTransaction, key: readonly unknown[]) {
  checkedSources.get(tx.client)?.set(JSON.stringify(key), Promise.resolve());
}

export async function checkOnce<T>(
  tx: AuthorizationTransaction,
  key: readonly unknown[],
  check: () => Promise<T>,
): Promise<T> {
  const checked = checkedSources.get(tx.client);
  if (!checked) return check();
  const id = JSON.stringify(key);
  const known = checked.get(id) as Promise<T> | undefined;
  if (known) return known;
  const result = check();
  checked.set(id, result);
  result.catch((error: unknown) => {
    if (error instanceof SourceAuthorizationUnavailable && checked.get(id) === result) checked.delete(id);
  });
  return result;
}
