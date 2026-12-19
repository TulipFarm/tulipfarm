import { fileURLToPath } from 'node:url';

export function apiBinary() {
  return (
    process.env.TULIPFARM_API_BINARY ?? fileURLToPath(new URL('../../../target/debug/tulipfarm-api', import.meta.url))
  );
}
