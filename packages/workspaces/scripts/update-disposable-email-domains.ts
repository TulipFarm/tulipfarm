import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

interface DomainSource {
  name: string;
  url: string;
  format: 'lines' | 'json-array';
}

const blocklistSources: readonly DomainSource[] = [
  {
    name: 'disposable-email-domains/disposable-email-domains',
    url: 'https://raw.githubusercontent.com/disposable-email-domains/disposable-email-domains/main/disposable_email_blocklist.conf',
    format: 'lines',
  },
  {
    name: 'disposable/disposable-email-domains',
    url: 'https://raw.githubusercontent.com/disposable/disposable-email-domains/master/domains.json',
    format: 'json-array',
  },
  {
    name: '7c/fakefilter',
    url: 'https://raw.githubusercontent.com/7c/fakefilter/main/txt/data.txt',
    format: 'lines',
  },
  {
    name: 'wesbos/burner-email-providers',
    url: 'https://raw.githubusercontent.com/wesbos/burner-email-providers/master/emails.txt',
    format: 'lines',
  },
];

const allowlistUrl = 'https://raw.githubusercontent.com/ilyasaftr/disposable-email-domains/main/lists/allow.txt';

const additionalBlockedDomains = [
  'fraspel.com',
  'funboku.com',
  'lazago.com',
  'linuzer.com',
  'mitsibishi.com',
  'smailr.com',
  'yetianyi.cv',
];

const protectedDomains = [
  '126.com',
  '163.com',
  'addy.io',
  'amazon.com',
  'anonaddy.com',
  'aol.com',
  'apple.com',
  'duck.com',
  'example.com',
  'example.net',
  'example.org',
  'fastmail.com',
  'github.com',
  'gmail.com',
  'gmx.com',
  'gmx.net',
  'google.com',
  'googlemail.com',
  'hey.com',
  'hotmail.com',
  'icloud.com',
  'live.com',
  'mac.com',
  'me.com',
  'microsoft.com',
  'mozmail.com',
  'naver.com',
  'outlook.com',
  'pm.me',
  'privaterelay.appleid.com',
  'proton.me',
  'protonmail.com',
  'qq.com',
  'rediffmail.com',
  'relay.firefox.com',
  'simplelogin.co',
  'simplelogin.com',
  'test.com',
  'tulipfarm.ai',
  'tuta.com',
  'tutanota.com',
  'yahoo.com',
  'yandex.com',
  'yandex.ru',
  'ymail.com',
  'zoho.com',
];

const protectedSuffixes = ['.edu', '.example', '.gov', '.invalid', '.local', '.localhost', '.mil', '.test'];

const domainPattern = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

function normalizeDomain(value: string): string | null {
  const domain = value
    .trim()
    .toLowerCase()
    .replace(/^\.+|\.+$/g, '');
  if (!domain || !domainPattern.test(domain)) return null;
  return domain;
}

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, { headers: { 'user-agent': 'tulipfarm-disposable-email-updater/1.0' } });
  if (!response.ok) throw new Error(`Failed to fetch ${url}: ${response.status} ${response.statusText}`);
  return response.text();
}

function parseLines(text: string): string[] {
  const domains: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const normalized = normalizeDomain(trimmed);
    if (normalized) domains.push(normalized);
  }
  return domains;
}

function parseJsonArray(text: string): string[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw new Error('Expected JSON array of domains');
  const domains: string[] = [];
  for (const item of parsed) {
    if (typeof item !== 'string') continue;
    const normalized = normalizeDomain(item);
    if (normalized) domains.push(normalized);
  }
  return domains;
}

function isProtected(domain: string, allowlist: ReadonlySet<string>): boolean {
  if (protectedSuffixes.some(suffix => domain.endsWith(suffix))) return true;
  let candidate = domain;
  for (;;) {
    if (allowlist.has(candidate)) return true;
    const dot = candidate.indexOf('.');
    if (dot === -1) return false;
    candidate = candidate.slice(dot + 1);
  }
}

async function main() {
  const outputPath = fileURLToPath(new URL('../data/disposable-email-domains.json', import.meta.url));
  const allowlist = new Set<string>(protectedDomains);
  for (const domain of parseLines(await fetchText(allowlistUrl))) allowlist.add(domain);

  const merged = new Set<string>();
  try {
    const existing = JSON.parse(readFileSync(outputPath, 'utf8')) as { domains?: unknown };
    if (Array.isArray(existing.domains)) {
      for (const item of existing.domains) {
        if (typeof item !== 'string') continue;
        const normalized = normalizeDomain(item);
        if (normalized) merged.add(normalized);
      }
    }
  } catch {}

  for (const source of blocklistSources) {
    const text = await fetchText(source.url);
    const domains = source.format === 'json-array' ? parseJsonArray(text) : parseLines(text);
    for (const domain of domains) merged.add(domain);
  }

  for (const domain of additionalBlockedDomains) {
    const normalized = normalizeDomain(domain);
    if (normalized) merged.add(normalized);
  }

  const domains = [...merged].filter(domain => !isProtected(domain, allowlist)).sort();
  const payload = {
    sources: blocklistSources.map(source => source.name),
    count: domains.length,
    domains,
  };
  writeFileSync(outputPath, `${JSON.stringify(payload)}\n`, 'utf8');
  console.log(`Wrote ${domains.length} disposable email domains to ${outputPath}`);
}

await main();
