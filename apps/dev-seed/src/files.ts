import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { createFiles } from '@tulipfarm/files';
import { createGoogleWorkspaceService } from '@tulipfarm/google-workspace';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { inTransaction } from '@tulipfarm/workspace-storage/provisioning';
import { workspaceNames } from '@tulipfarm/workspace-storage/runtime';
import { chatObjectStore } from '@tulipfarm/workspaces/chat-objects';
import type { SeedContext } from './context.ts';
import { apiOrigin, assertLoopback } from './env.ts';
import { fakeGoogleEmail, fakeGoogleResponse, fakeGoogleToken } from './fake-google.ts';
import { recordEntity } from './manifest.ts';
import { unavailable, type Target } from './options.ts';
import { stableId } from './random.ts';
import { sampleFiles } from './sample-files.ts';

async function backdateFiles(workspaceId: string, dates: [string, Date][]) {
  const table = `"${workspaceNames(workspaceId).schema}".tf_files`;
  const client = new Client({ connectionString: process.env.WORKSPACE_PROVISIONING_DATABASE_URL });
  await client.connect();
  try {
    await inTransaction(client, async tx => {
      await tx.query(`ALTER TABLE ${table} DISABLE TRIGGER tf_files_stamp_modified`);
      for (const [id, date] of dates)
        await tx.query(`UPDATE ${table} SET created_at = $2, modified_at = $2 WHERE id = $1`, [id, date]);
      await tx.query(`ALTER TABLE ${table} ENABLE TRIGGER tf_files_stamp_modified`);
    });
  } finally {
    await client.end();
  }
}

export async function seedFiles(context: SeedContext, target: Target) {
  const { workspace, owner } = target;
  const endpoint = process.env.TULIPFARM_OBJECT_STORAGE_ENDPOINT;
  if (!endpoint || !process.env.TULIPFARM_OBJECT_STORAGE_FILES_BUCKET) {
    unavailable(context, target, 'files', 'Files need the local object store from `pnpm dev:setup`.');
    return;
  }
  assertLoopback('TULIPFARM_OBJECT_STORAGE_ENDPOINT', endpoint);
  const objects = chatObjectStore()!;
  try {
    const files = createFiles(context.runtime, objects);
    const dates: [string, Date][] = [];
    for (const [index, file] of sampleFiles.entries()) {
      const found = await files.suggestions(workspace.id, owner.id, { query: file.name });
      const existing = found.items.find(item => item.name === file.name);
      const id = existing?.id ?? stableId('file', workspace.id, file.name);
      if (!existing)
        await files.upload(
          workspace.id,
          owner.id,
          id,
          { name: file.name, parentId: null, mediaType: file.mediaType },
          file.content,
        );
      const daysAgo = (index * 7) % sampleFiles.length;
      dates.push([id, new Date(Date.UTC(2026, 11, 24 - daysAgo, 12))]);
      recordEntity(workspace, 'files', { id, label: file.name });
    }
    await backdateFiles(workspace.id, dates);
    delete workspace.unavailable.files;
  } finally {
    objects.close();
  }
}

export async function seedGoogleDrive(context: SeedContext, target: Target) {
  const { workspace, owner } = target;
  const year = 365 * 24 * 60 * 60 * 1000;
  const service = createGoogleWorkspaceService({
    runtime: context.runtime,
    keyring: integrationCredentialKeyring(),
    config: {
      clientId: 'tulipfarm-seed',
      clientSecret: 'tulipfarm-seed',
      redirectUri: `${apiOrigin()}/v1/google-workspace/callback`,
    },
    now: () => Date.now() + 10 * year,
    providerFetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname !== 'oauth2.googleapis.com') return fakeGoogleResponse(url);
      return Response.json({
        access_token: fakeGoogleToken,
        refresh_token: fakeGoogleToken,
        token_type: 'Bearer',
        expires_in: 3600,
        scope: new URLSearchParams(String(init?.body)).get('code') ?? '',
      });
    },
  });
  const status = await service.status(workspace.id, owner.id);
  if (status.status !== 'disconnected') {
    context.log(`  Google is already connected as ${status.email}; left as it is.`);
    return;
  }
  const principal = { userId: owner.id, sessionId: randomUUID() };
  const { authorizationUrl } = await service.begin(workspace.id, principal, undefined, { apps: ['drive', 'sheets'] });
  const request = new URL(authorizationUrl).searchParams;
  const connected = await service.complete(principal, { state: request.get('state')!, code: request.get('scope')! });
  if (connected.status === 'connected')
    recordEntity(workspace, 'google-drive', { id: connected.integrationId, label: fakeGoogleEmail });
}
