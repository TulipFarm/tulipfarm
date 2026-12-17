import assert from 'node:assert/strict';
import { randomBytes, webcrypto } from 'node:crypto';
import test from 'node:test';
import {
  buildVapidAuthorizationHeader,
  encryptWebPushPayload,
  fromBase64Url,
  generateVapidKeyPair,
  sendWebPush,
  toBase64Url,
} from '../src/web-push.ts';

const subtle = webcrypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function decryptAes128Gcm(
  encrypted: Uint8Array,
  receiverPrivateKey: CryptoKey,
  receiverPublicRaw: Uint8Array,
  authSecret: Uint8Array,
): Promise<string> {
  const salt = encrypted.subarray(0, 16);
  const keyIdLen = encrypted[20]!;
  const asPublic = encrypted.subarray(21, 21 + keyIdLen);
  const ciphertext = encrypted.subarray(21 + keyIdLen);

  const senderPublicKey = await subtle.importKey(
    'raw',
    toArrayBuffer(asPublic),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    [],
  );
  const sharedSecret = new Uint8Array(
    await subtle.deriveBits({ name: 'ECDH', public: senderPublicKey }, receiverPrivateKey, 256),
  );

  const prefix = encoder.encode('WebPush: info\0');
  const keyInfo = new Uint8Array(prefix.byteLength + receiverPublicRaw.byteLength + asPublic.byteLength);
  keyInfo.set(prefix, 0);
  keyInfo.set(receiverPublicRaw, prefix.byteLength);
  keyInfo.set(asPublic, prefix.byteLength + receiverPublicRaw.byteLength);

  const ikmKey = await subtle.importKey('raw', toArrayBuffer(sharedSecret), 'HKDF', false, ['deriveBits']);
  const ikm = new Uint8Array(
    await subtle.deriveBits(
      { name: 'HKDF', hash: 'SHA-256', salt: toArrayBuffer(authSecret), info: toArrayBuffer(keyInfo) },
      ikmKey,
      256,
    ),
  );

  const prkKey = await subtle.importKey('raw', toArrayBuffer(ikm), 'HKDF', false, ['deriveBits']);
  const cek = new Uint8Array(
    await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(encoder.encode('Content-Encoding: aes128gcm\0')),
      },
      prkKey,
      128,
    ),
  );
  const nonce = new Uint8Array(
    await subtle.deriveBits(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: toArrayBuffer(salt),
        info: toArrayBuffer(encoder.encode('Content-Encoding: nonce\0')),
      },
      prkKey,
      96,
    ),
  );

  const aesKey = await subtle.importKey('raw', toArrayBuffer(cek), 'AES-GCM', false, ['decrypt']);
  const decrypted = new Uint8Array(
    await subtle.decrypt({ name: 'AES-GCM', iv: toArrayBuffer(nonce) }, aesKey, toArrayBuffer(ciphertext)),
  );
  assert.equal(decrypted[decrypted.byteLength - 1], 0x02);
  return decoder.decode(decrypted.subarray(0, decrypted.byteLength - 1));
}

test('VAPID keypair signs ES256 JWT verifiable with public key', async () => {
  const keys = await generateVapidKeyPair();
  const header = await buildVapidAuthorizationHeader(
    'https://fcm.googleapis.com/fcm/send/test-token',
    { ...keys, subject: 'mailto:notifications@tulipfarm.ai' },
    1_700_000_000,
  );
  assert.match(header, /^vapid t=[^,]+, k=/);
  const match = header.match(/^vapid t=([^,]+), k=(.+)$/);
  assert.ok(match);
  const [, jwt, publicKeyB64] = match;
  assert.equal(publicKeyB64, keys.publicKey);
  const [h, p, s] = jwt!.split('.');
  assert.ok(h && p && s);
  const claims = JSON.parse(decoder.decode(fromBase64Url(p)));
  assert.equal(claims.aud, 'https://fcm.googleapis.com');
  assert.equal(claims.sub, 'mailto:notifications@tulipfarm.ai');
  assert.equal(claims.exp, 1_700_000_000 + 12 * 3600);

  const pubKey = await subtle.importKey(
    'raw',
    toArrayBuffer(fromBase64Url(keys.publicKey)),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify'],
  );
  const ok = await subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    pubKey,
    toArrayBuffer(fromBase64Url(s)),
    toArrayBuffer(encoder.encode(`${h}.${p}`)),
  );
  assert.equal(ok, true);
});

test('RFC 8291 aes128gcm payload round-trips cleanly with receiver ECDH key', async () => {
  const receiver = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const receiverPublicRaw = new Uint8Array(await subtle.exportKey('raw', receiver.publicKey));
  const authSecret = new Uint8Array(randomBytes(16));
  const payload = JSON.stringify({
    title: 'Assigned to you',
    body: 'TUL-42 Ship desktop Web Push',
    url: '/acme/tasks/TUL-42',
  });
  const encrypted = await encryptWebPushPayload(payload, {
    p256dh: toBase64Url(receiverPublicRaw),
    auth: toBase64Url(authSecret),
  });
  const decrypted = await decryptAes128Gcm(encrypted, receiver.privateKey, receiverPublicRaw, authSecret);
  assert.equal(decrypted, payload);
});

test('sendWebPush classifies 201 sent, 410 gone, 429 retry, and 400 failed', async () => {
  const vapid = { ...(await generateVapidKeyPair()), subject: 'mailto:notifications@tulipfarm.ai' };
  const receiver = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const receiverPublicRaw = new Uint8Array(await subtle.exportKey('raw', receiver.publicKey));
  const subscription = {
    endpoint: 'https://updates.push.services.mozilla.com/wpush/v2/test',
    p256dh: toBase64Url(receiverPublicRaw),
    auth: toBase64Url(new Uint8Array(randomBytes(16))),
  };
  for (const [statusCode, expected] of [
    [201, 'sent'],
    [410, 'gone'],
    [404, 'gone'],
    [429, 'retry'],
    [503, 'retry'],
    [400, 'failed'],
  ] as const) {
    let seenEncoding: string | null = null;
    const result = await sendWebPush({
      subscription,
      payload: { title: 'Reminder', body: 'Check task' },
      vapid,
      fetcher: async (_input, init) => {
        const headers = new Headers(init?.headers);
        seenEncoding = headers.get('content-encoding');
        return new Response(null, { status: statusCode });
      },
    });
    assert.equal(seenEncoding, 'aes128gcm');
    assert.equal(result.status, expected);
    assert.equal(result.statusCode, statusCode);
  }
});
