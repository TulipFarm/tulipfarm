import assert from 'node:assert/strict';
import test from 'node:test';
import { registerExtension, resetExtensions } from '@tulipfarm/extensions';
import { identifyUser, identifyWorkspace, trackEvent } from '../src/index.ts';

async function recorder(t) {
  t.after(resetExtensions);
  const seen = [];
  await registerExtension(
    {
      name: 'analytics-fixture',
      register(slots) {
        slots.analytics({
          capture: event => seen.push(['capture', event]),
          group: group => seen.push(['group', group]),
          person: person => seen.push(['person', person]),
        });
      },
    },
    { app: 'api', env: {} },
  );
  return seen;
}

test('trackEvent sends declared properties with the workspace group, and drops the rest', async t => {
  const seen = await recorder(t);
  trackEvent('task_completed', { workspaceId: 'w1' }, { outcome: 'failed', prompt: 'secret' });
  trackEvent('member_invited', { userId: 'u1', workspaceId: 'w1' }, { resend: true });
  trackEvent('user_signed_up', { userId: 'u2' });
  trackEvent('user_signed_up', {});
  trackEvent('not_an_event', { userId: 'u1' });
  assert.deepEqual(seen, [
    [
      'capture',
      {
        event: 'task_completed',
        distinctId: 'workspace:w1',
        properties: { outcome: 'failed', workspace_id: 'w1' },
        groups: { workspace: 'w1' },
      },
    ],
    [
      'capture',
      {
        event: 'member_invited',
        distinctId: 'u1',
        properties: { resend: true, workspace_id: 'w1' },
        groups: { workspace: 'w1' },
      },
    ],
    ['capture', { event: 'user_signed_up', distinctId: 'u2', properties: {} }],
  ]);
});

test('profiles store the workspace name, slug and creation time, and only the email domain', async t => {
  const seen = await recorder(t);
  identifyWorkspace({ id: 'w1', name: 'Acme', slug: 'acme', createdAt: new Date('2026-01-01T00:00:00Z') });
  identifyUser({ id: 'u1', email: 'Ada@Example.COM' });
  identifyUser({ id: 'u2' });
  assert.deepEqual(seen, [
    [
      'group',
      {
        type: 'workspace',
        key: 'w1',
        properties: { name: 'Acme', slug: 'acme', created_at: '2026-01-01T00:00:00.000Z' },
      },
    ],
    ['person', { distinctId: 'u1', properties: { email_domain: 'example.com' } }],
    ['person', { distinctId: 'u2', properties: {} }],
  ]);
  assert.ok(!JSON.stringify(seen).includes('Ada@'), 'the email address is never stored');
});

test('trackEvent validates properties for creation and connection events', async t => {
  const seen = await recorder(t);
  const id = '11111111-1111-4111-8111-111111111111';
  trackEvent('table_created', { userId: 'u1', workspaceId: 'w1' }, { table_id: id });
  trackEvent('skill_created', { userId: 'u1', workspaceId: 'w1' }, { skill_id: id });
  trackEvent('app_created', { userId: 'u1', workspaceId: 'w1' }, { app_id: id, kind: 'internal' });
  trackEvent('project_created', { userId: 'u1', workspaceId: 'w1' }, { project_id: id });
  trackEvent('system_package_installed', { userId: 'u1', workspaceId: 'w1' }, { installation_id: id });
  trackEvent('mcp_connected', { userId: 'u1', workspaceId: 'w1' }, { integration_id: id, hosted: true });
  trackEvent('knowledge_source_added', { userId: 'u1', workspaceId: 'w1' }, { provider: 'slack' });
  assert.deepEqual(
    seen.map(([, event]) => [event.event, event.properties]),
    [
      ['table_created', { table_id: id, workspace_id: 'w1' }],
      ['skill_created', { skill_id: id, workspace_id: 'w1' }],
      ['app_created', { app_id: id, kind: 'internal', workspace_id: 'w1' }],
      ['project_created', { project_id: id, workspace_id: 'w1' }],
      ['system_package_installed', { installation_id: id, workspace_id: 'w1' }],
      ['mcp_connected', { integration_id: id, hosted: true, workspace_id: 'w1' }],
      ['knowledge_source_added', { provider: 'slack', workspace_id: 'w1' }],
    ],
  );
});
