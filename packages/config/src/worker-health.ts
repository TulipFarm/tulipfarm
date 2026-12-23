import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { createServer, get } from 'node:https';
import type { LookupFunction } from 'node:net';
import { createSecureContext, type TLSSocket } from 'node:tls';

export const workerHost = 'worker.internal';
export const workerPort = 9443;

function identity(role: 'api' | 'worker', env: NodeJS.ProcessEnv) {
  const { WORKER_HEALTH_URL: url, WORKER_HEALTH_CA: ca, WORKER_HEALTH_CERT: cert, WORKER_HEALTH_KEY: key } = env;
  if ([url, ca, cert, key].every(value => value === undefined)) return null;
  try {
    if (!ca || !cert || !key || url !== `https://${workerHost}:${workerPort}`) throw new Error();
    const issuer = new X509Certificate(ca);
    const leaf = new X509Certificate(cert);
    if (
      !issuer.ca ||
      leaf.ca ||
      leaf.subjectAltName !== `DNS:${role}.internal` ||
      !leaf.checkIssued(issuer) ||
      !leaf.verify(issuer.publicKey) ||
      [issuer, leaf].some(c => c.validFromDate.getTime() > Date.now() || c.validToDate.getTime() <= Date.now())
    )
      throw new Error();
    const tls = {
      ca: issuer.toString(),
      cert: leaf.toString(),
      key,
      minVersion: 'TLSv1.3' as const,
      rejectUnauthorized: true,
    };
    createSecureContext(tls);
    return tls;
  } catch {
    throw new Error('Invalid worker health identity or endpoint');
  }
}

export function workerHealthProbe(env: NodeJS.ProcessEnv, lookup?: LookupFunction) {
  const tls = identity('api', env);
  if (!tls) return;
  return () =>
    new Promise<void>((resolve, reject) => {
      get(
        {
          ...tls,
          host: workerHost,
          port: workerPort,
          path: '/health',
          agent: false,
          ...(lookup ? { lookup } : {}),
          signal: AbortSignal.timeout(3000),
        },
        response => {
          const socket = response.socket as TLSSocket;
          const ok =
            socket.authorized &&
            socket.getPeerX509Certificate()?.subjectAltName === 'DNS:worker.internal' &&
            response.statusCode === 204;
          response.destroy();
          if (ok) resolve();
          else reject(new Error('Worker health unavailable'));
        },
      ).on('error', reject);
    });
}

export async function listenWorkerHealth(env: NodeJS.ProcessEnv, ready: () => boolean, host = '0.0.0.0') {
  const tls = identity('worker', env);
  if (!tls) return;
  const server = createServer({ ...tls, requestCert: true, handshakeTimeout: 3000 }, (request, response) => {
    const socket = request.socket as TLSSocket;
    const authorized = socket.authorized && socket.getPeerX509Certificate()?.subjectAltName === 'DNS:api.internal';
    const health = request.method === 'GET' && request.url === '/health';
    response.writeHead(!authorized ? 403 : !health ? 404 : ready() ? 204 : 503, { Connection: 'close' }).end();
  });
  server.setTimeout(5000);
  server.listen(workerPort, host);
  await once(server, 'listening');
  return async () => {
    server.close();
    server.closeAllConnections();
    await once(server, 'close');
  };
}
