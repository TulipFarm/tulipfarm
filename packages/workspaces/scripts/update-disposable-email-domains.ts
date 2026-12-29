import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const denylistUrl = 'https://raw.githubusercontent.com/ilyasaftr/disposable-email-domains/main/lists/deny.txt';
const allowlistUrl = 'https://raw.githubusercontent.com/ilyasaftr/disposable-email-domains/main/lists/allow.txt';

const additionalBlockedDomains = [
  '8alias.com',
  '8shield.net',
  'aleeas.com',
  'dralias.com',
  'fraspel.com',
  'passfwd.com',
  'passinbox.com',
  'passmail.com',
  'passmail.net',
  'silomails.com',
  'simplelogin.co',
  'simplelogin.com',
  'simplelogin.fr',
  'slmail.me',
  'slmails.com',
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
  const outputPath = fileURLToPath(new URL('../data/disposable-email-domains.txt', import.meta.url));
  const [denyText, allowText] = await Promise.all([fetchText(denylistUrl), fetchText(allowlistUrl)]);
  const allowlist = new Set<string>(protectedDomains);
  for (const domain of parseLines(allowText)) allowlist.add(domain);

  const blocked = new Set<string>(parseLines(denyText).filter(domain => !isProtected(domain, allowlist)));
  for (const domain of additionalBlockedDomains) blocked.add(domain);

  const domains = [...blocked].sort();
  writeFileSync(outputPath, `${domains.join('\n')}\n`, 'utf8');
  console.log(`Wrote ${domains.length} disposable email domains to ${outputPath}`);
}

await main();
