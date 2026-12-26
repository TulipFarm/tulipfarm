import { createHmac, hkdfSync, timingSafeEqual } from 'node:crypto';
import { parseKeyring, type Environment } from '@tulipfarm/keyring';
import { appIdSchema, type AppId } from '../ids.ts';

declare const handleBrand: unique symbol;
export type RequestHandleKey = { readonly accepted: readonly Buffer[] };

export type RequestHandle = string & { readonly [handleBrand]: true };

export type SignedRequestHandle = { readonly handle: RequestHandle; readonly appId: AppId; readonly mintedAt: number };

const appBytes = 16;
const mintedBytes = 4;
const randomLength = 12;
const macLength = 16;
const signed = appBytes + mintedBytes + randomLength;
const handlePattern = /^tfr_[A-Za-z0-9_-]{64}$/;

export function requestHandleKey(env: Environment): RequestHandleKey {
  const keyring = parseKeyring(env, 'WORKSPACE_RUNTIME');
  const derive = (key: Buffer) =>
    Buffer.from(hkdfSync('sha256', key, Buffer.alloc(0), 'tulipfarm app request handle v2', 32));
  return { accepted: [keyring.key, ...keyring.previous.values()].map(derive) };
}

const mac = (key: Buffer, body: Buffer) => createHmac('sha256', key).update(body).digest().subarray(0, macLength);

export function verifyRequestHandle(key: RequestHandleKey, input: unknown): SignedRequestHandle | null {
  if (typeof input !== 'string' || !handlePattern.test(input)) return null;
  const bytes = Buffer.from(input.slice(4), 'base64url');
  const body = bytes.subarray(0, signed);
  const tag = bytes.subarray(signed);
  if (!key.accepted.some(accepted => timingSafeEqual(tag, mac(accepted, body)))) return null;
  const hex = body.subarray(0, appBytes).toString('hex');
  const appId = appIdSchema.parse(
    `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
  );
  return { handle: input as RequestHandle, appId, mintedAt: body.readUInt32BE(appBytes) };
}
