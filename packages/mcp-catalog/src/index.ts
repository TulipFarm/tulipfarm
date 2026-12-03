import catalog from './generated/catalog.json' with { type: 'json' };
import type { McpCatalogApp } from './schema.ts';

export * from './schema.ts';

export const mcpCatalog = catalog as McpCatalogApp[];

const byId = new Map(mcpCatalog.map(app => [app.id, app]));
export const mcpCatalogApp = (id: string) => byId.get(id);

const normalize = (url: string) => {
  try {
    const parsed = new URL(url.replaceAll(/\{([a-z][a-z0-9-]*)\}/g, 'x-$1-x'));
    return `${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return url;
  }
};
const byEndpoint = new Map(
  mcpCatalog.flatMap(app => (app.remote && !app.remote.variables ? [[normalize(app.remote.url), app] as const] : [])),
);
const templates = mcpCatalog.flatMap(app => {
  if (!app.remote?.variables) return [];
  let source = normalize(app.remote.url).replaceAll(/[.*+?^$()|[\]\\]/g, '\\$&');
  for (const { name } of app.remote.variables) source = source.replaceAll(`x-${name}-x`, '[^/]+');
  return [{ app, pattern: new RegExp(`^${source}$`, 'i') }];
});
export const mcpCatalogAppByEndpoint = (url: string) => {
  const key = normalize(url.split('?')[0]!);
  return byEndpoint.get(key) ?? templates.find(template => template.pattern.test(key))?.app;
};

export const isHosted = (app: McpCatalogApp) => Boolean(app.remote && !app.remote.unreachableSince);

export const iconUrls = (app: McpCatalogApp) => ({
  ...(app.icons.lobehub && {
    lobehub: `https://unpkg.com/@lobehub/icons-static-svg@latest/icons/${app.icons.lobehub.toLowerCase()}.svg`,
  }),
  ...(app.icons.simpleIcons && { simpleIcons: `https://cdn.simpleicons.org/${app.icons.simpleIcons}` }),
});
