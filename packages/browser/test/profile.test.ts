import assert from 'node:assert/strict';
import test from 'node:test';
import type { BrowserSiteState } from '../src/contracts.ts';
import { extractSiteState, filterProfileState, mergePreservedSites, profileSitesOf } from '../src/profile.ts';

const cookie = (domain: string, name = 'sid') => ({
  name,
  value: 'v',
  domain,
  path: '/',
  expires: -1,
  httpOnly: true,
  secure: true,
  sameSite: 'Lax' as const,
});

const sampleState: BrowserSiteState = {
  cookies: [
    cookie('.github.com', 'user_session'),
    cookie('avatars.github.com', 'cdn'),
    cookie('app.linear.app', 'lin'),
    cookie('.acme.com', 'shared'),
  ],
  origins: [
    { origin: 'https://github.com', localStorage: [{ name: 'theme', value: 'dark' }] },
    { origin: 'https://app.linear.app', localStorage: [{ name: 'k', value: '1' }] },
    { origin: 'https://empty.example.com', localStorage: [] },
    { origin: 'https://portal.acme.com', localStorage: [{ name: 'token', value: 'x' }] },
  ],
};

test('profileSitesOf normalizes domains, collapses subdomains under parent, and ignores empty origins', () => {
  assert.deepEqual(profileSitesOf(sampleState), ['acme.com', 'app.linear.app', 'github.com']);
});

test('filterProfileState excludes cookies and origins belonging to excluded sites', () => {
  const filtered = filterProfileState(sampleState, ['acme.com']);
  assert.deepEqual(profileSitesOf(filtered), ['app.linear.app', 'github.com']);
  assert.equal(
    filtered.cookies.some(c => c.domain.includes('acme.com')),
    false,
  );
  assert.equal(
    filtered.origins.some(o => o.origin.includes('acme.com')),
    false,
  );
});

test('extractSiteState extracts matching site and subdomain cookies and origins', () => {
  const github = extractSiteState(sampleState, 'github.com');
  assert.deepEqual(
    github.cookies.map(c => c.domain),
    ['.github.com', 'avatars.github.com'],
  );
  assert.deepEqual(
    github.origins.map(o => o.origin),
    ['https://github.com'],
  );
});

test('mergePreservedSites keeps previous personal cookies and origins for excluded shared sites', () => {
  const previous: BrowserSiteState = {
    cookies: [cookie('.acme.com', 'personal_sid'), cookie('.github.com', 'old')],
    origins: [{ origin: 'https://portal.acme.com', localStorage: [{ name: 'me', value: '1' }] }],
  };
  const nextFiltered = filterProfileState(sampleState, ['acme.com']);
  const merged = mergePreservedSites(nextFiltered, previous, ['acme.com']);
  assert.deepEqual(
    merged.cookies.filter(c => c.domain.includes('acme.com')).map(c => c.name),
    ['personal_sid'],
  );
  assert.deepEqual(
    merged.origins.filter(o => o.origin.includes('acme.com')).map(o => o.localStorage[0]?.name),
    ['me'],
  );
  assert.deepEqual(profileSitesOf(merged), ['acme.com', 'app.linear.app', 'github.com']);
});
