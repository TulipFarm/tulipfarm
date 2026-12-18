import { readFileSync } from 'node:fs';

function loadBuiltInDomains(): ReadonlySet<string> {
  const raw = readFileSync(new URL('../data/disposable-email-domains.txt', import.meta.url), 'utf8');
  const domains = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const domain = line.trim();
    if (domain && !domain.startsWith('#')) domains.add(domain);
  }
  return domains;
}

const builtInDomains = loadBuiltInDomains();

export function disposableEmailBlockingEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env.BLOCK_DISPOSABLE_EMAILS?.trim().toLowerCase() !== 'false';
}

export function disposableEmailDomains(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  const raw = env.DISPOSABLE_EMAIL_DOMAINS;
  if (!raw?.trim()) return new Set();
  const domains = new Set<string>();
  for (const entry of raw.split(',')) {
    const domain = entry
      .trim()
      .toLowerCase()
      .replace(/^\.+|\.+$/g, '');
    if (domain) domains.add(domain);
  }
  return domains;
}

export function isDisposableEmail(address: string, extraDomains?: ReadonlySet<string>) {
  const parts = address.trim().toLowerCase().split('@');
  if (parts.length !== 2) return false;
  const domain = parts[1]!.replace(/\.+$/, '');
  if (!domain) return false;
  let candidate = domain;
  for (;;) {
    if (builtInDomains.has(candidate) || extraDomains?.has(candidate)) return true;
    const dot = candidate.indexOf('.');
    if (dot === -1) return false;
    candidate = candidate.slice(dot + 1);
  }
}
