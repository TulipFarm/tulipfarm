import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createWorkspaceMcpApi } from '../src/workspace-mcp-service.ts';

const row = version => ({
  id: '6f1c2a9e-4b7d-4c1e-9a2f-3d5e8b7c1a04',
  name: 'Signing in',
  endpoint: 'https://mcp.example.test/tools',
  ownership: 'personal',
  authMethod: 'oauth',
  kind: 'remote',
  package: null,
  egress: null,
  version,
  authorizationEpoch: 1,
  lifecycle: 'authorizing',
  discovery: 'idle',
  statusReason: null,
  capabilities: { manage: true, use: true },
  barrierActionId: null,
  blocked: false,
});

test('listing integrations rereads when sign-in changes one mid-read, then gives up after three tries', async () => {
  let version = 1;
  let settlesAt = 3;
  let lists = 0;
  const api = createWorkspaceMcpApi({
    runtime: {},
    service: {
      list: async () => (lists++, [row(version)]),
      status: async () => row(version < settlesAt ? ++version : version),
    },
    catalog: {},
    oauth: {},
    admissionEnabled: false,
    dispatchEnabled: false,
    permissions: {},
    authorizeSelection: async () => {},
    authorizeSources: async () => {},
  });
  const listed = await api.integrations('workspace', 'user');
  assert.equal(lists, 3);
  assert.deepEqual(
    listed.integrations.map(integration => [integration.version, integration.status]),
    [[3, 'oauth-pending']],
  );

  lists = 0;
  settlesAt = Infinity;
  await assert.rejects(api.integrations('workspace', 'user'), { code: 'mcp-conflict' });
  assert.equal(lists, 3);
});

test('paused integrations expose paused without another member barrierActionId and unsupported tools never report changed', async () => {
  const pausedRow = {
    ...row(2),
    ownership: 'shared',
    lifecycle: 'active',
    blocked: true,
    barrierActionId: null,
    serverIdentity: 'a'.repeat(64),
    approvedDescriptor: false,
  };
  const tools = [
    {
      name: 'query',
      present: true,
      discovered_revision: 'rev-1',
      enabled_revision: 'rev-1',
      standing_exception: true,
      policy_version: 2,
      compatibility_reason: null,
      tool: {
        name: 'query',
        description: 'Run query',
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
      },
    },
    {
      name: 'frontend_observability',
      present: true,
      discovered_revision: 'rev-2',
      enabled_revision: null,
      standing_exception: false,
      policy_version: 3,
      compatibility_reason: 'unsupported-schema',
      tool: {
        name: 'frontend_observability',
        description: 'Complex tool',
        inputSchema: { type: 'object' },
      },
    },
  ];
  const api = createWorkspaceMcpApi({
    runtime: {
      transaction: async (_workspaceId, _compatibility, run) =>
        run({
          schema: 'ws_test',
          client: {
            query: async sql =>
              sql.includes('tf_memberships')
                ? {
                    rows: [
                      {
                        id: '00000000-0000-4000-8000-000000000001',
                        user_id: 'user',
                        role: 'admin',
                        removed_at: null,
                      },
                    ],
                    rowCount: 1,
                  }
                : sql.includes('tf_teams')
                  ? { rows: [], rowCount: 0 }
                  : { rows: [{ '?column?': 1 }], rowCount: 1 },
          },
        }),
    },
    service: {
      list: async () => [pausedRow],
      status: async () => pausedRow,
      tools: async () => tools,
      grants: async () => ({
        memberIds: [],
        teamIds: [],
        workspace: true,
        managers: { memberIds: [], teamIds: [] },
      }),
      descriptorStatus: async () => ({ kind: 'chat-only', reason: 'not approved' }),
    },
    catalog: {},
    oauth: {},
    admissionEnabled: false,
    dispatchEnabled: false,
    permissions: {},
    authorizeSelection: async () => {},
    authorizeSources: async () => {},
  });
  const detail = await api.detail('workspace', 'user', pausedRow.id);
  assert.equal(detail.integration.paused, true);
  assert.equal(detail.integration.barrier, null);
  assert.equal(detail.integration.pause?.canAdminUnpause, true);
  assert.equal(detail.integration.pause?.inFlight, false);
  assert.equal(detail.integration.statusReason, 'An unresolved action pauses this integration.');
  assert.equal(detail.tools.find(tool => tool.name === 'frontend_observability')?.review, 'new');
  assert.equal(detail.tools.find(tool => tool.name === 'query')?.review, 'reviewed');
});
