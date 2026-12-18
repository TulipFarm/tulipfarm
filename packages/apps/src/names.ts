import { createHash } from 'node:crypto';
import { z } from 'zod';

export const reservedAppNames: ReadonlySet<string> = new Set([
  'www',
  'app',
  'api',
  'admin',
  'auth',
  'login',
  'mail',
  'status',
  'docs',
  'help',
  'support',
  'blog',
  'cdn',
  'static',
  'assets',
  // eslint-disable-next-line tulipfarm/product-copy -- A reserved hostname, not user-facing copy.
  'preview',
  'gateway',
  'stg',
  'stage',
  'staging',
  'dev',
  'test',
  'tulipfarm',
  'ha',
  'jellyfin',
  'pi',
  'packs',
]);
export const reservedAppSlugs: ReadonlySet<string> = new Set(['new']);
export const reservedPageSlugs: ReadonlySet<string> = new Set(['edit', 'settings', 'versions']);

export const appSlugSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/)
  .refine(slug => !reservedAppSlugs.has(slug), { error: 'Reserved app slug' })
  .brand<'AppSlug'>();
export type AppSlug = z.infer<typeof appSlugSchema>;

export function appSlugFromTitle(title: string) {
  const base = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '');
  return appSlugSchema.safeParse(base).success ? base : 'app';
}

export const appNameSchema = z
  .string()
  .regex(/^[a-z0-9](?:[a-z0-9-]{1,61}[a-z0-9])$/)
  .refine(name => !name.includes('--'), { error: 'App names cannot contain --' })
  .refine(name => !reservedAppNames.has(name), { error: 'Reserved app name' })
  .refine(name => !sharedPreviewLabel.test(name), { error: 'Reserved app name' })
  .brand<'AppName'>();
export type AppName = z.infer<typeof appNameSchema>;

export const previewKeyPattern = /^[a-z2-7]{26}$/;

const previewKeyAlphabet = 'abcdefghijklmnopqrstuvwxyz234567';

export function livePreviewKeyOf(previewKey: string): string {
  const digest = createHash('sha256').update(`live:${previewKey}`).digest();
  return Array.from(digest.subarray(0, 26), byte => previewKeyAlphabet[byte % 32]).join('');
}

const sharedPreviewPrefix = 'pv-';
const sharedPreviewLabel = /^pv-[a-z2-7]{26}$/;

export type PreviewHosts = { readonly domain: string; readonly prefix: string };

export function previewHosts(previewDomain: string, sitesDomain?: string): PreviewHosts {
  const domain = previewDomain
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  const shared =
    sitesDomain !== undefined &&
    sitesDomain
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, '') === domain;
  return { domain, prefix: shared ? sharedPreviewPrefix : '' };
}

export function previewHostOf(hosts: PreviewHosts, previewKey: string) {
  return `${hosts.prefix}${previewKey}.${hosts.domain}`;
}

export function previewKeyOf(host: string | undefined, hosts: PreviewHosts): string | null | undefined {
  const name = host?.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  if (!name?.endsWith(`.${hosts.domain}`)) return undefined;
  const label = name.slice(0, -hosts.domain.length - 1);
  if (!label.startsWith(hosts.prefix)) return undefined;
  const key = label.slice(hosts.prefix.length);
  return previewKeyPattern.test(key) ? key : null;
}
