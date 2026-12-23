import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workerHost, workerPort } from '../src/worker-health.ts';

const host = '127.0.0.1';
export const lookup = (_, options, done) =>
  options.all ? done(null, [{ address: host, family: 4 }]) : done(null, host, 4);
export function identities() {
  const cwd = mkdtempSync(join(tmpdir(), 'rpc-'));
  const openssl = (...args) => execFileSync('openssl', args, { cwd, stdio: 'ignore' });
  const pem = file => readFileSync(join(cwd, file), 'utf8');
  try {
    const key = ['-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'];
    openssl(
      'req',
      '-new',
      '-x509',
      ...key,
      '-keyout',
      'ca.key',
      '-out',
      'ca.crt',
      '-days',
      '1',
      '-subj',
      '/CN=fixture',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
    );
    function issue(name, purpose) {
      openssl('req', '-new', ...key, '-keyout', 'leaf.key', '-out', 'leaf.csr', '-subj', `/CN=${name}`);
      writeFileSync(
        join(cwd, 'extensions'),
        `subjectAltName=DNS:${name}.internal\nextendedKeyUsage=${purpose}\nbasicConstraints=CA:FALSE\n`,
      );
      openssl(
        'x509',
        '-req',
        '-in',
        'leaf.csr',
        '-CA',
        'ca.crt',
        '-CAkey',
        'ca.key',
        '-CAcreateserial',
        '-days',
        '1',
        '-extfile',
        'extensions',
        '-out',
        'leaf.crt',
      );
      return {
        WORKER_HEALTH_URL: `https://${workerHost}:${workerPort}`,
        WORKER_HEALTH_CA: pem('ca.crt'),
        WORKER_HEALTH_CERT: pem('leaf.crt'),
        WORKER_HEALTH_KEY: pem('leaf.key'),
      };
    }
    return {
      api: issue('api', 'clientAuth'),
      worker: issue('worker', 'serverAuth'),
      other: issue('other', 'clientAuth,serverAuth'),
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
