import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Environment } from '@tulipfarm/keyring';

export type AppKeyRoot = { readonly current: Buffer; readonly accepted: readonly Buffer[] };

export const appKeyHeader = 'TulipFarm-App-Key';

const hexKey = /^[a-f0-9]{64}$/i;
const keyPattern = /^tfk_[A-Za-z0-9_-]{43}$/;
const label = 'tulipfarm app key v1\0';

export function appKeyRoot(env: Environment): AppKeyRoot | null {
  const raw = env.TULIPFARM_APP_KEY_ROOT?.trim();
  if (!raw) return null;
  const keys = raw.split(',').map(key => key.trim());
  if (!keys.every(key => hexKey.test(key)))
    throw new Error('TULIPFARM_APP_KEY_ROOT must be comma-separated 64-character hex keys');
  const accepted = keys.map(key => Buffer.from(key, 'hex'));
  return { current: accepted[0]!, accepted };
}

const mac = (root: Buffer, releaseId: string) => createHmac('sha256', root).update(label).update(releaseId).digest();

export function appReleaseKey(root: AppKeyRoot, releaseId: string): string {
  return `tfk_${mac(root.current, releaseId).toString('base64url')}`;
}

export function verifyAppKey(root: AppKeyRoot, releaseId: string, input: unknown): boolean {
  if (typeof input !== 'string' || !keyPattern.test(input)) return false;
  const presented = Buffer.from(input.slice(4), 'base64url');
  if (presented.length !== 32) return false;
  let matched = false;
  for (const accepted of root.accepted) matched = timingSafeEqual(presented, mac(accepted, releaseId)) || matched;
  return matched;
}
