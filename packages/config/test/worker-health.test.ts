import assert from 'node:assert/strict';
import { get } from 'node:https';
import { test } from 'node:test';
import { listenWorkerHealth, workerHealthProbe } from '../src/worker-health.ts';
import { identities, lookup } from './worker-identities.ts';

test('worker health accepts only the API over mutually authenticated TLS', async t => {
  const { api, worker, other } = identities();
  assert.equal(workerHealthProbe({}), undefined);
  assert.throws(() => workerHealthProbe({ ...api, WORKER_HEALTH_KEY: '' }));
  assert.throws(() => workerHealthProbe(worker));
  const close = await listenWorkerHealth(worker, () => true, '127.0.0.1');
  t.after(close!);
  await workerHealthProbe(api, lookup)!();
  await assert.rejects(workerHealthProbe(identities().api, lookup)!());
  const request = identity =>
    new Promise((resolve, reject) => {
      get(
        `${api.WORKER_HEALTH_URL}/health`,
        {
          lookup,
          agent: false,
          ca: api.WORKER_HEALTH_CA,
          cert: identity?.WORKER_HEALTH_CERT,
          key: identity?.WORKER_HEALTH_KEY,
        },
        response => {
          response.resume();
          resolve(response.statusCode);
        },
      ).on('error', reject);
    });
  await assert.rejects(request(undefined));
  assert.equal(await request(other), 403);
});
