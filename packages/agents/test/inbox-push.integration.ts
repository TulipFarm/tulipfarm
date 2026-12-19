import assert from 'node:assert/strict';
import { randomBytes, randomUUID, webcrypto } from 'node:crypto';
import { test } from 'node:test';
import { createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { createTableService } from '@tulipfarm/tables/service';
import { activeGeneration } from '@tulipfarm/tables/store';
import { taskFields } from '@tulipfarm/tables/tasks-table';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createInboxPushNotifier } from '../src/inbox-push.ts';
import { createConversations } from '../../conversations/src/index.ts';
import { createFollowUps } from '../src/follow-ups.ts';
import { createRowWork } from '../src/row-work.ts';
import { generateVapidKeyPair, toBase64Url } from '../src/web-push.ts';

const subtle = webcrypto.subtle;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

async function decryptPayload(
  encrypted: Uint8Array,
  receiverPrivateKey: CryptoKey,
  receiverPublicRaw: Uint8Array,
  authSecret: Uint8Array,
): Promise<Record<string, unknown>> {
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
  return JSON.parse(decoder.decode(decrypted.subarray(0, decrypted.byteLength - 1))) as Record<string, unknown>;
}

async function createReceiver() {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const publicRaw = new Uint8Array(await subtle.exportKey('raw', pair.publicKey));
  const auth = new Uint8Array(randomBytes(16));
  return {
    privateKey: pair.privateKey,
    publicRaw,
    auth,
    p256dhB64: toBase64Url(publicRaw),
    authB64: toBase64Url(auth),
  };
}

async function setupHarness(t: test.TestContext) {
  const db = await fixture();
  let runtime: ReturnType<typeof createWorkspaceRuntime> | undefined;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await loadPlatformBaseline(db.platform);
  const workspace = await db.create(await workspaceTableMigrations());
  const schema = `"${workspace.names.schema}"`;
  runtime = createWorkspaceRuntime({
    resolveCredential: async () => ({
      workspaceId: workspace.id,
      generation: 1,
      connectionString: db.login(workspace),
    }),
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 30,
  });
  const query = async (sql: string, params?: unknown[]) => (await db.platform.query(sql, params)).rows;
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  const [{ id: tableId }] = (await query(
    `SELECT core_definition->>'id' AS id FROM ${schema}.tf_system_tables WHERE kind='tasks'`,
  )) as [{ id: string }];
  const { revision: tableRevision } = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    activeGeneration(tx, tableId),
  );
  const work = createRowWork(runtime, commonCompatibility);
  return { db, runtime, workspace, schema, query, tables, tableId, tableRevision, work };
}

test('push and slack notification preferences and subscriptions round-trip cleanly', async t => {
  const { workspace, work } = await setupHarness(t);

  const initialPush = await work.pushPreferences(workspace.id, workspace.userId);
  assert.deepEqual(initialPush, {
    subscribed: false,
    subscriptionCount: 0,
    endpoints: [],
    recentDeliveries: [],
    kinds: { assigned: true, waiting: true, finished: true, failed: true, mention: true, reminder: true },
  });

  const receiverA = await createReceiver();
  const receiverB = await createReceiver();
  const endpointA = 'https://fcm.googleapis.com/fcm/send/device-a';
  const endpointB = 'https://updates.push.services.mozilla.com/wpush/v2/device-b';

  const afterSubA = await work.upsertPushSubscription(workspace.id, workspace.userId, {
    endpoint: endpointA,
    p256dh: receiverA.p256dhB64,
    auth: receiverA.authB64,
    userAgent: 'Chrome/130',
  });
  assert.equal(afterSubA.subscribed, true);
  assert.equal(afterSubA.subscriptionCount, 1);

  const afterDedup = await work.upsertPushSubscription(workspace.id, workspace.userId, {
    endpoint: endpointA,
    p256dh: receiverA.p256dhB64,
    auth: receiverA.authB64,
    userAgent: 'Chrome/131',
  });
  assert.equal(afterDedup.subscriptionCount, 1);

  const afterSubB = await work.upsertPushSubscription(workspace.id, workspace.userId, {
    endpoint: endpointB,
    p256dh: receiverB.p256dhB64,
    auth: receiverB.authB64,
  });
  assert.equal(afterSubB.subscriptionCount, 2);

  const mutedPush = await work.setPushPreferences(workspace.id, workspace.userId, {
    kinds: { assigned: false, waiting: true, finished: false, failed: true, mention: true, reminder: false },
  });
  assert.deepEqual(mutedPush.kinds, {
    assigned: false,
    waiting: true,
    finished: false,
    failed: true,
    mention: true,
    reminder: false,
  });

  const afterDeleteA = await work.deletePushSubscription(workspace.id, workspace.userId, { endpoint: endpointA });
  assert.equal(afterDeleteA.subscribed, true);
  assert.equal(afterDeleteA.subscriptionCount, 1);

  const afterDeleteB = await work.deletePushSubscription(workspace.id, workspace.userId, { endpoint: endpointB });
  assert.equal(afterDeleteB.subscribed, false);
  assert.equal(afterDeleteB.subscriptionCount, 0);

  const updatedSlack = await work.setSlackPreferences(workspace.id, workspace.userId, {
    kinds: { assigned: true, waiting: true, finished: false, failed: false, mention: true, reminder: false },
  });
  assert.equal(updatedSlack.connected, false);
  assert.deepEqual(updatedSlack.kinds, {
    assigned: true,
    waiting: true,
    finished: false,
    failed: false,
    mention: true,
    reminder: false,
  });
});

test('only requested chat reminders reach Inbox and subscribed, unmuted browsers once', async t => {
  const { runtime, workspace: w, schema, query, work } = await setupHarness(t);
  const chats = createConversations(runtime);
  const followUps = createFollowUps(runtime);
  const receiver = await createReceiver();
  await work.upsertPushSubscription(w.id, w.userId, {
    endpoint: 'https://fcm.googleapis.com/fcm/send/reminders',
    p256dh: receiver.p256dhB64,
    auth: receiver.authB64,
  });
  const received = [];
  const notifier = createInboxPushNotifier({
    runtime,
    vapid: { ...(await generateVapidKeyPair()), subject: 'mailto:notifications@tulipfarm.ai' },
    rowLink: async () => undefined,
    chatLink: async (_, id) => `/acme/chat/${id}`,
    snoozeLink: async () => '/acme/inbox',
    fetcher: async (_, init) => {
      received.push(
        await decryptPayload(new Uint8Array(init.body), receiver.privateKey, receiver.publicRaw, receiver.auth),
      );
      return new Response(null, { status: 201 });
    },
  });
  for (const mode of ['ordinary', 'cancelled', 'enabled', 'immediate', 'muted']) {
    const chatId = randomUUID();
    await chats.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const { turnId } = await chats.send(w.id, w.userId, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Remind me' }],
    });
    const { followUp } = await followUps.schedule(
      w.id,
      { kind: 'human', membershipId: w.membershipId, userId: w.userId },
      randomUUID(),
      { conversationId: chatId, turnId, sources: [] },
      {
        ...(mode === 'ordinary'
          ? { tool: 'followups.schedule', instruction: 'Private instructions' }
          : { tool: 'followups.notify', browserReminder: 'Get ready' }),
        delayMinutes: mode === 'immediate' ? 0 : 5,
      },
    );
    if (mode === 'cancelled') await followUps.cancelInChat(w.id, w.userId, chatId, followUp.id);
    await work.setPushPreferences(w.id, w.userId, {
      kinds: { assigned: true, waiting: true, finished: true, failed: true, mention: true, reminder: mode !== 'muted' },
    });
    assert.equal((await work.inbox(w.id, w.userId)).open, mode === 'immediate' ? 1 : 0);
    await query(`UPDATE ${schema}.tf_follow_ups SET due_at=now()-interval '1 second' WHERE id=$1`, [followUp.id]);
    const fired = await followUps.due(w.id, chats.send);
    assert.deepEqual(fired, mode === 'ordinary' ? [chatId] : []);
    const { items } = await work.inbox(w.id, w.userId);
    assert.equal(items.length, mode === 'ordinary' || mode === 'cancelled' ? 0 : 1);
    assert.equal(await notifier.notify(w.id), mode === 'enabled' || mode === 'immediate' ? 1 : 0);
    assert.equal(await notifier.notify(w.id), 0);
    if (mode === 'enabled') {
      assert.equal(received[0].url, `/acme/chat/${chatId}`);
      assert.equal(received[0].body, 'Get ready');
      const id = items[0].id;
      assert.equal(await work.snooze(w.id, w.userId, id, new Date(0).toISOString()), 'invalid-time');
      for (const minutes of [5, 60]) {
        const until = new Date(Date.now() + minutes * 60_000);
        assert.equal(await work.snooze(w.id, w.userId, id, until.toISOString()), 'snoozed');
        assert.deepEqual(await work.snoozes(w.id, w.userId), [{ item_id: id, wake_at: until }]);
        assert.equal(await notifier.notify(w.id), 0);
      }
      await query(`UPDATE ${schema}.tf_inbox_snoozes SET wake_at=now() WHERE item_id=$1`, [id]);
      assert.deepEqual(await work.snoozes(w.id, w.userId), []);
      assert.equal(await notifier.notify(w.id), 1);
      assert.equal(received[1].url, '/acme/inbox');
      assert.equal(await notifier.notify(w.id), 0);
    }
    if (items.length) {
      assert.equal(items[0].chatId, chatId);
      await work.markDone(w.id, w.userId, items[0].id);
      assert.equal((await work.inbox(w.id, w.userId)).open, 0);
    }
  }
});

test('attention delivery recovers across workers without replaying accepted or withdrawn requests', async t => {
  const { runtime, workspace: w, schema, query, work } = await setupHarness(t);
  const receiver = await createReceiver();
  for (const browser of ['first', 'second']) {
    await work.upsertPushSubscription(w.id, w.userId, {
      endpoint: `https://fcm.googleapis.com/fcm/send/${browser}`,
      p256dh: receiver.p256dhB64,
      auth: receiver.authB64,
    });
  }
  await query(`UPDATE ${schema}.tf_web_push_subscriptions SET created_at=now()-interval '3 hours'`);
  let keys = ['workflow:approval', 'code:question', 'coach:attention'];
  const calls = { first: 0, second: 0 };
  let retry = true;
  const vapid = { ...(await generateVapidKeyPair()), subject: 'mailto:notifications@tulipfarm.ai' };
  const worker = () =>
    createInboxPushNotifier({
      runtime,
      vapid,
      rowLink: async () => undefined,
      attentionItems: async (_, userId, membershipId) => {
        assert.equal(userId, w.userId);
        assert.equal(membershipId, w.membershipId);
        return keys.map(key => ({
          key,
          createdAt: new Date(Date.now() - 7200000).toISOString(),
          payload: {
            kind: 'waiting' as const,
            title: 'Needs action',
            body: 'Open Inbox',
            url: '/acme/inbox',
            tag: key,
          },
        }));
      },
      fetcher: async input => {
        if (String(input).endsWith('/first')) {
          calls.first++;
          return new Response(null, { status: 201 });
        }
        calls.second++;
        return new Response(null, { status: retry ? 503 : 201 });
      },
    });
  await Promise.all([worker().notify(w.id), worker().notify(w.id)]);
  assert.deepEqual(calls, { first: 3, second: 3 });
  assert.equal(await worker().notify(w.id), 0);
  retry = false;
  keys = keys.slice(1);
  await query(`UPDATE ${schema}.tf_push_deliveries SET next_attempt_at=now()-interval '1 second' WHERE status='retry'`);
  assert.equal(await worker().notify(w.id), 2);
  assert.deepEqual(calls, { first: 3, second: 5 });
  assert.equal(await worker().notify(w.id), 0);
  assert.equal((await query(`SELECT * FROM ${schema}.tf_push_deliveries WHERE status='accepted'`)).length, 5);
});

test('inbox push notifier delivers encrypted payloads, respects mutes, and prunes 410 Gone subscriptions', async t => {
  const { runtime, workspace, schema, query, tables, tableId, tableRevision, work } = await setupHarness(t);
  const vapid = { ...(await generateVapidKeyPair()), subject: 'mailto:notifications@tulipfarm.ai' };

  const liveReceiver = await createReceiver();
  const staleReceiver = await createReceiver();
  const liveEndpoint = 'https://fcm.googleapis.com/fcm/send/live-browser';
  const staleEndpoint = 'https://fcm.googleapis.com/fcm/send/stale-browser';

  await work.upsertPushSubscription(workspace.id, workspace.userId, {
    endpoint: liveEndpoint,
    p256dh: liveReceiver.p256dhB64,
    auth: liveReceiver.authB64,
  });
  await work.upsertPushSubscription(workspace.id, workspace.userId, {
    endpoint: staleEndpoint,
    p256dh: staleReceiver.p256dhB64,
    auth: staleReceiver.authB64,
  });
  await work.setPushPreferences(workspace.id, workspace.userId, {
    kinds: { assigned: true, waiting: true, finished: false, failed: true, mention: true, reminder: true },
  });

  const rowId = randomUUID();
  await tables.mutate(workspace.id, workspace.userId, {
    tableId,
    revision: tableRevision,
    kind: 'create',
    recordId: rowId,
    values: { [taskFields.title]: { kind: 'text', value: 'Ship browser notifications' } },
  });

  await query(
    `INSERT INTO ${schema}.tf_inbox_items(id, membership_id, kind, table_id, row_id, source_id, summary)
     VALUES ($1, $2, 'waiting', $3, $4, $6, 'Needs your approval'),
            ($5, $2, 'finished', $3, $4, $7, 'Muted kind should not send')`,
    [randomUUID(), workspace.membershipId, tableId, rowId, randomUUID(), randomUUID(), randomUUID()],
  );

  const requests: { url: string; auth: string | null; urgency: string | null; body: Uint8Array }[] = [];
  const notifier = createInboxPushNotifier({
    runtime,
    vapid,
    rowLink: async (_ws, tId, rId) => `/acme/tables/${tId}?row=${rId}`,
    taskLink: async (_ws, key) => `/acme/tasks/${key}`,
    fetcher: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const body =
        init?.body instanceof Uint8Array
          ? init.body
          : init?.body instanceof ArrayBuffer
            ? new Uint8Array(init.body)
            : new Uint8Array();
      requests.push({
        url,
        auth: headers.get('authorization'),
        urgency: headers.get('urgency'),
        body,
      });
      if (url === staleEndpoint) return new Response(null, { status: 410 });
      return new Response(null, { status: 201 });
    },
  });

  const sentFirst = await notifier.notify(workspace.id);
  assert.equal(sentFirst, 1);
  assert.equal(requests.length, 2);

  const liveReq = requests.find(r => r.url === liveEndpoint);
  assert.ok(liveReq);
  assert.match(liveReq.auth ?? '', /^vapid t=[^,]+, k=/);
  assert.equal(liveReq.urgency, 'high');

  const decrypted = await decryptPayload(
    liveReq.body,
    liveReceiver.privateKey,
    liveReceiver.publicRaw,
    liveReceiver.auth,
  );
  assert.equal(decrypted.title, 'Waiting for you');
  assert.equal(decrypted.kind, 'waiting');
  assert.match(String(decrypted.body), /Ship browser notifications/);
  assert.match(String(decrypted.body), /Needs your approval/);
  assert.match(String(decrypted.url), /^\/acme\/tasks\/TUL-/);

  const prefsAfterGone = await work.pushPreferences(workspace.id, workspace.userId);
  assert.equal(prefsAfterGone.subscriptionCount, 1);
  const waiting = prefsAfterGone.recentDeliveries?.find(item => item.kind === 'waiting');
  assert.equal(waiting?.accepted, 1);
  assert.equal(waiting?.failed, 1);

  const [{ last_delivered_at }] = (await query(
    `SELECT last_delivered_at FROM ${schema}.tf_web_push_subscriptions WHERE endpoint = $1`,
    [liveEndpoint],
  )) as [{ last_delivered_at: Date | null }];
  assert.ok(last_delivered_at);

  const sentSecond = await notifier.notify(workspace.id);
  assert.equal(sentSecond, 0);
  await query(
    `UPDATE ${schema}.tf_inbox_items SET created_at=clock_timestamp(),push_notified_at=NULL WHERE kind='waiting' AND row_id=$1`,
    [rowId],
  );
  assert.equal(await notifier.notify(workspace.id), 1);
  assert.equal(await notifier.notify(workspace.id), 0);
});
