import { createConnection, createServer } from 'node:net';

async function bridge(socketPath: string | undefined, portValue: string | undefined) {
  const port = Number(portValue);
  if (!socketPath || !port) return;
  const server = createServer(client => {
    const upstream = createConnection(socketPath);
    client.unref();
    upstream.unref();
    client.pipe(upstream).pipe(client);
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once('error', error => (error.code === 'EADDRINUSE' ? resolve() : reject(error)));
    server.listen(port, '127.0.0.1', resolve);
  });
  server.unref();
}

await bridge(process.env.TULIPFARM_TEST_DATABASE_SOCKET, process.env.TULIPFARM_TEST_DATABASE_PORT);
await bridge(process.env.TULIPFARM_TEST_VALKEY_SOCKET, process.env.TULIPFARM_TEST_VALKEY_PORT);
