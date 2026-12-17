import { randomBytes, webcrypto } from 'node:crypto';
import { z } from 'zod';

const subtle = webcrypto.subtle;
const encoder = new TextEncoder();

export const webPushSubscriptionSchema = z.object({
  endpoint: z
    .url()
    .max(2048)
    .refine(value => new URL(value).protocol === 'https:', { message: 'Push endpoint must use HTTPS' }),
  p256dh: z.string().min(1).max(512),
  auth: z.string().min(1).max(256),
});
export type WebPushSubscriptionKeys = z.infer<typeof webPushSubscriptionSchema>;

export const vapidConfigSchema = z.object({
  publicKey: z.string().min(1),
  privateKey: z.string().min(1),
  subject: z
    .string()
    .min(1)
    .refine(value => value.startsWith('mailto:') || value.startsWith('https://'), {
      message: 'VAPID subject must start with mailto: or https://',
    }),
});
export type VapidConfig = z.infer<typeof vapidConfigSchema>;

export type WebPushSendResult =
  | { status: 'sent'; statusCode: number }
  | { status: 'gone'; statusCode: number }
  | { status: 'retry'; statusCode: number }
  | { status: 'failed'; statusCode: number };

export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export function fromBase64Url(value: string): Uint8Array {
  return new Uint8Array(Buffer.from(value, 'base64url'));
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function parseUncompressedP256PublicKey(encoded: string): { x: Uint8Array; y: Uint8Array; raw: Uint8Array } {
  const raw = fromBase64Url(encoded);
  if (raw.byteLength !== 65 || raw[0] !== 0x04) {
    throw new Error('Invalid uncompressed P-256 public key');
  }
  return { raw, x: raw.subarray(1, 33), y: raw.subarray(33, 65) };
}

export async function generateVapidKeyPair(): Promise<{ publicKey: string; privateKey: string }> {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const jwk = await subtle.exportKey('jwk', pair.privateKey);
  if (!jwk.x || !jwk.y || !jwk.d) throw new Error('Failed to export P-256 VAPID JWK');
  const rawPublic = concatBytes(new Uint8Array([0x04]), fromBase64Url(jwk.x), fromBase64Url(jwk.y));
  return { publicKey: toBase64Url(rawPublic), privateKey: jwk.d };
}

async function importVapidPrivateKey(config: VapidConfig) {
  const { x, y } = parseUncompressedP256PublicKey(config.publicKey);
  const d = fromBase64Url(config.privateKey);
  if (d.byteLength !== 32) throw new Error('Invalid P-256 private key length');
  return subtle.importKey(
    'jwk',
    {
      kty: 'EC',
      crv: 'P-256',
      x: toBase64Url(x),
      y: toBase64Url(y),
      d: toBase64Url(d),
    },
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
}

export async function buildVapidAuthorizationHeader(
  endpoint: string,
  config: VapidConfig,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string> {
  const parsed = vapidConfigSchema.parse(config);
  const aud = new URL(endpoint).origin;
  const header = toBase64Url(encoder.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = toBase64Url(
    encoder.encode(
      JSON.stringify({
        aud,
        exp: nowSeconds + 12 * 3600,
        sub: parsed.subject,
      }),
    ),
  );
  const signingInput = encoder.encode(`${header}.${payload}`);
  const privateKey = await importVapidPrivateKey(parsed);
  const signature = new Uint8Array(
    await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, toArrayBuffer(signingInput)),
  );
  const jwt = `${header}.${payload}.${toBase64Url(signature)}`;
  return `vapid t=${jwt}, k=${parsed.publicKey}`;
}

async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const baseKey = await subtle.importKey('raw', toArrayBuffer(ikm), 'HKDF', false, ['deriveBits']);
  const bits = await subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: toArrayBuffer(salt), info: toArrayBuffer(info) },
    baseKey,
    length * 8,
  );
  return new Uint8Array(bits);
}

export async function encryptWebPushPayload(
  plaintext: string | Uint8Array,
  keys: { p256dh: string; auth: string },
  options?: { salt?: Uint8Array; recordSize?: number },
): Promise<Uint8Array> {
  const uaPublic = parseUncompressedP256PublicKey(keys.p256dh).raw;
  const authSecret = fromBase64Url(keys.auth);
  if (authSecret.byteLength !== 16) throw new Error('Invalid Web Push auth secret length');

  const receiverKey = await subtle.importKey(
    'raw',
    toArrayBuffer(uaPublic),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const ephemeral = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const asPublic = new Uint8Array(await subtle.exportKey('raw', ephemeral.publicKey));
  const sharedSecret = new Uint8Array(
    await subtle.deriveBits({ name: 'ECDH', public: receiverKey }, ephemeral.privateKey, 256),
  );

  const keyInfo = concatBytes(encoder.encode('WebPush: info\0'), uaPublic, asPublic);
  const ikm = await hkdf(authSecret, sharedSecret, keyInfo, 32);

  const salt = options?.salt ?? new Uint8Array(randomBytes(16));
  const cek = await hkdf(salt, ikm, encoder.encode('Content-Encoding: aes128gcm\0'), 16);
  const nonce = await hkdf(salt, ikm, encoder.encode('Content-Encoding: nonce\0'), 12);

  const plainBytes = typeof plaintext === 'string' ? encoder.encode(plaintext) : plaintext;
  const padded = concatBytes(plainBytes, new Uint8Array([0x02]));
  const aesKey = await subtle.importKey('raw', toArrayBuffer(cek), 'AES-GCM', false, ['encrypt']);
  const ciphertext = new Uint8Array(
    await subtle.encrypt({ name: 'AES-GCM', iv: toArrayBuffer(nonce) }, aesKey, toArrayBuffer(padded)),
  );

  const recordSize = options?.recordSize ?? 4096;
  const header = new Uint8Array(16 + 4 + 1 + asPublic.byteLength);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, recordSize, false);
  header[20] = asPublic.byteLength;
  header.set(asPublic, 21);

  return concatBytes(header, ciphertext);
}

export async function sendWebPush(options: {
  subscription: WebPushSubscriptionKeys;
  payload: unknown;
  vapid: VapidConfig;
  ttlSeconds?: number;
  urgency?: 'very-low' | 'low' | 'normal' | 'high';
  fetcher?: typeof fetch;
}): Promise<WebPushSendResult> {
  const subscription = webPushSubscriptionSchema.parse(options.subscription);
  const vapid = vapidConfigSchema.parse(options.vapid);
  const serialized = typeof options.payload === 'string' ? options.payload : JSON.stringify(options.payload);
  const body = await encryptWebPushPayload(serialized, subscription);
  const authorization = await buildVapidAuthorizationHeader(subscription.endpoint, vapid);
  const fetcher = options.fetcher ?? fetch;
  const response = await fetcher(subscription.endpoint, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Encoding': 'aes128gcm',
      'Content-Type': 'application/octet-stream',
      TTL: String(options.ttlSeconds ?? 86_400),
      Urgency: options.urgency ?? 'normal',
    },
    body: toArrayBuffer(body),
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status >= 200 && response.status < 300) {
    return { status: 'sent', statusCode: response.status };
  }
  if (response.status === 404 || response.status === 410) {
    return { status: 'gone', statusCode: response.status };
  }
  if (response.status === 429 || response.status >= 500) {
    return { status: 'retry', statusCode: response.status };
  }
  return { status: 'failed', statusCode: response.status };
}
