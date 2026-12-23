import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';

export function gatewayBinary() {
  return (
    process.env.TULIPFARM_GATEWAY_BINARY ??
    fileURLToPath(new URL('../../../target/debug/tulipfarm-gateway', import.meta.url))
  );
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  server.close();
  await once(server, 'close');
  return port;
}

export async function rustGateway(env: NodeJS.ProcessEnv) {
  const port = await freePort();
  const child = spawn(gatewayBinary(), [], {
    env: { ...env, HOST: '127.0.0.1', PORT: String(port) },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const closed = once(child, 'close');
  const close = async () => {
    child.kill('SIGTERM');
    await closed;
  };
  for (let attempt = 0; attempt < 100; attempt++) {
    if (child.exitCode !== null) throw new Error(`The gateway exited before it was ready (${child.exitCode})`);
    const ready = await fetch(`http://127.0.0.1:${port}/`).then(
      () => true,
      () => false,
    );
    if (ready) return { port, close };
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  await close();
  throw new Error('The gateway did not become ready');
}
