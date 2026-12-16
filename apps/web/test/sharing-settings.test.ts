import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { createServer } from 'vite';
import type * as Capabilities from '../src/features/access/capabilities.ts';

const server = await createServer({
  server: { middlewareMode: true },
  appType: 'custom',
  optimizeDeps: { noDiscovery: true, include: [] },
});
after(() => server.close());
const capabilities = (await server.ssrLoadModule('/src/features/access/capabilities.ts')) as typeof Capabilities;

test('formatCapabilitySubjects defaults empty and admins-only lists to Admin', () => {
  const teams = new Map<string, string>();
  const members = new Map<string, string>();
  assert.equal(capabilities.formatCapabilitySubjects([], teams, members), 'Admin');
  assert.equal(capabilities.formatCapabilitySubjects([{ kind: 'admins' }], teams, members), 'Admin');
});

test('formatCapabilitySubjects prefers Everyone when everyone is included', () => {
  const teams = new Map([['team-1', 'Engineering']]);
  const members = new Map([['mem-1', 'Amina']]);
  assert.equal(
    capabilities.formatCapabilitySubjects(
      [{ kind: 'team', id: 'team-1' }, { kind: 'everyone' }, { kind: 'member', id: 'mem-1' }],
      teams,
      members,
    ),
    'Everyone',
  );
});

test('formatCapabilitySubjects joins team and member labels with safe fallbacks', () => {
  const teams = new Map([['team-1', 'Revenue']]);
  const members = new Map([['mem-1', 'Priya Patel']]);
  assert.equal(
    capabilities.formatCapabilitySubjects(
      [
        { kind: 'admins' },
        { kind: 'team', id: 'team-1' },
        { kind: 'team', id: 'team-missing' },
        { kind: 'member', id: 'mem-1' },
        { kind: 'member', id: 'mem-missing' },
      ],
      teams,
      members,
    ),
    'Admin, Revenue, Team, Priya Patel, Member',
  );
});
