import { searchRegistry } from '@tulipfarm/workspace-mcp-transport';

export function workspaceMcpCatalog(search: typeof searchRegistry = searchRegistry) {
  return {
    async search(query: string) {
      return {
        source: 'Official MCP Registry' as const,
        entries: (await search(query)).slice(0, 50).map(entry => ({
          id: entry.id,
          name: entry.title,
          description: entry.description,
          version: entry.version,
          endpoint: entry.endpoint,
          transport: entry.transport ?? null,
          package: entry.package ?? null,
          compatibility: entry.status === 'deprecated' ? ('unsupported' as const) : ('unknown' as const),
          reason:
            entry.status === 'deprecated'
              ? 'Registry listing is deprecated.'
              : entry.package
                ? 'Runs as a hosted package. Compatibility has not been verified.'
                : entry.compatibility === 'template-required'
                  ? 'Resolve endpoint template values before connecting.'
                  : 'Compatibility and authentication have not been verified.',
          authentication: entry.authentication === 'headers-required' ? ('headers' as const) : ('unknown' as const),
        })),
      };
    },
  };
}
