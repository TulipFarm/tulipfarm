import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchRegistry } from '@tulipfarm/workspace-mcp-transport';
import { mcpCatalogSchema } from '../src/workspace-mcp-contracts.ts';
import { workspaceMcpCatalog } from '../src/workspace-mcp-catalog.ts';

const server = (name: string, remotes = 1, status = 'active') => ({
  server: {
    name,
    version: '1.0',
    description: 'Example remote tools',
    remotes: Array.from({ length: remotes }, (_, index) => ({
      type: 'streamable-http',
      url: `https://mcp-${index}.example.com/${name}`,
    })),
  },
  _meta: {
    'io.modelcontextprotocol.registry/official': { status, updatedAt: '2026-10-02T00:00:00Z', isLatest: true },
  },
});
const catalog = (names: () => Iterable<ReturnType<typeof server>>) =>
  workspaceMcpCatalog(query =>
    searchRegistry(query, {
      fetcher: async input => {
        const search = new URL(String(input)).searchParams.get('search') ?? '';
        const servers = [];
        for (const item of names()) if (item.server.name.includes(search)) servers.push(item);
        return Response.json({ servers: servers.slice(0, 30), metadata: {} });
      },
    }),
  );

test('search finds the last server of a registry larger than one hundred thousand', async () => {
  const found = await catalog(function* () {
    for (let index = 0; index <= 100000; index++) yield server(`org.example/server-${index}`);
  }).search('server-100000');
  assert.deepEqual(mcpCatalogSchema.parse(found), found);
  assert.deepEqual(
    found.entries.map(entry => [entry.name, entry.endpoint, entry.authentication, entry.compatibility]),
    [['org.example/server-100000', 'https://mcp-0.example.com/org.example/server-100000', 'unknown', 'unknown']],
  );
});

test('search marks deprecated servers unsupported and stays within the response limit', async () => {
  const found = await catalog(() => [
    server('org.example/old', 1, 'deprecated'),
    server('org.example/wide', 64),
    server('org.example/wider', 64),
  ]).search('org.example');
  assert.deepEqual(mcpCatalogSchema.parse(found), found);
  assert.equal(found.entries.length, 50);
  assert.equal(found.entries[0]?.compatibility, 'unsupported');
});
