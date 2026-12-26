import { BookOpenIcon, DatabaseIcon, GlobeIcon, PlugIcon, SparkleIcon, UsersIcon } from '@tulipfarm/icons';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';

export function toolVisual(tool: string, brand?: Brand | null) {
  if (brand) return <BrandIcon brand={brand} size="inline" />;
  if (/^(tables|rows|schema)\./.test(tool)) return <DatabaseIcon size="sm" />;
  if (tool.startsWith('skills.')) return <BookOpenIcon size="sm" />;
  if (tool.startsWith('knowledge.')) return <BookOpenIcon size="sm" />;
  if (tool.startsWith('agents.')) return <UsersIcon size="sm" />;
  if (tool === 'web.fetch' || tool === 'files.read') return <BookOpenIcon size="sm" />;
  if (tool.startsWith('web.') || tool.startsWith('browser.') || tool === 'api.request') return <GlobeIcon size="sm" />;
  if (tool.startsWith('mcp.')) return <PlugIcon size="sm" />;
  return <SparkleIcon size="sm" />;
}
