import { randomUUID } from 'node:crypto';
import type { AuthorizationTransaction, HumanActor } from '@tulipfarm/access';
import { keepConfiguration } from '@tulipfarm/config/keep';
import {
  createKeepClient,
  keepMemberScope,
  keepProfilePath,
  type KeepClient,
  type KeepErrorCode,
  type KeepMemoryResult,
  type KeepRevision,
  type KeepScope,
} from '@tulipfarm/memory-keep';
import { log } from '@tulipfarm/observability';
import { workspaceIdFromSchema } from '@tulipfarm/workspace-storage/runtime';
import type { PersonalMemory } from '@tulipfarm/memory-core/personal-memory-contracts';

export type PersonalMemoryTransaction = AuthorizationTransaction & { commonVersion?: number; workspaceId?: string };

export type PersonalMemoryUnavailableReason = 'unavailable' | 'not-configured' | 'updating';

export class PersonalMemoryConflict extends Error {
  constructor() {
    super('personal_memory_conflict');
    this.name = 'PersonalMemoryConflict';
  }
}

export class PersonalMemoryUnavailable extends Error {
  readonly reason: PersonalMemoryUnavailableReason;
  constructor(reason: PersonalMemoryUnavailableReason) {
    super('personal-memory-unavailable');
    this.name = 'PersonalMemoryUnavailable';
    this.reason = reason;
  }
}

export class PersonalMemoryRejected extends Error {
  readonly code: KeepErrorCode;
  constructor(code: KeepErrorCode) {
    super('personal-memory-rejected');
    this.name = 'PersonalMemoryRejected';
    this.code = code;
  }
}

export const keepForgetScrubVersion = 94;
const writeTimeoutMs = 5000;

type Dependencies = {
  readonly client: () => KeepClient | undefined;
};

function defaults(): Dependencies {
  let client: KeepClient | undefined | null = null;
  return {
    client() {
      if (client !== null) return client;
      const configuration = keepConfiguration();
      client =
        configuration.status === 'configured'
          ? createKeepClient({
              endpoint: configuration.endpoint,
              token: configuration.token,
              timeoutMs: writeTimeoutMs,
            })
          : undefined;
      return client;
    },
  };
}

let dependencies = defaults();

export function configureKeepPersonalMemory(options: { client?: KeepClient | undefined }) {
  dependencies = { client: 'client' in options ? () => options.client : dependencies.client };
  return () => {
    dependencies = defaults();
  };
}

export type PersonalMemoryMode = { readonly kind: 'keep'; readonly client: KeepClient; readonly scope: KeepScope };

export function personalMemoryMode(tx: PersonalMemoryTransaction, actor: HumanActor): PersonalMemoryMode {
  const client = dependencies.client();
  if (!client) throw new PersonalMemoryUnavailable('not-configured');
  return {
    kind: 'keep',
    client,
    scope: keepMemberScope(tx.workspaceId ?? workspaceIdFromSchema(tx.schema), actor.membershipId),
  };
}

type Keep = PersonalMemoryMode;

export type KeepProfile =
  | { readonly kind: 'empty' }
  | {
      readonly kind: 'active' | 'trashed';
      readonly head: KeepRevision;
      readonly text: string;
      readonly revisions: number;
    };

const maximumRevision = 2147483646;

export function keepRevision(profile: KeepProfile) {
  if (profile.kind === 'empty') return 0;
  const revision = profile.head.seq * 2 + (profile.kind === 'trashed' ? 1 : 0);
  if (revision > maximumRevision) throw new PersonalMemoryRejected('limit_exceeded');
  return revision;
}

export function failed(result: Exclude<KeepMemoryResult<unknown>, { status: 'ok' }>, operation: string): never {
  log('warn', 'dependency', 'call_failed', {
    operation: `keep.memory.${operation}`,
    outcome: result.status,
    ...('reason' in result && result.reason ? { reason: result.reason } : {}),
    ...('code' in result && result.code ? { code: result.code } : {}),
  });
  if (result.status === 'unavailable') throw new PersonalMemoryUnavailable('unavailable');
  if (result.status === 'rejected') throw new PersonalMemoryRejected(result.code);
  throw new PersonalMemoryConflict();
}

export async function once<T>(operation: () => Promise<KeepMemoryResult<T>>) {
  const result = await operation();
  return result.status === 'unavailable' && (result.reason === 'timeout' || result.reason === 'unreachable')
    ? operation()
    : result;
}

export async function readKeepProfile(keep: Keep): Promise<KeepProfile> {
  const target = { scope: keep.scope, path: keepProfilePath };
  for (let attempt = 0; attempt < 3; attempt++) {
    const history = await keep.client.history(target);
    if (history.status === 'not_found') return { kind: 'empty' };
    if (history.status !== 'ok') failed(history, 'history');
    const head = history.value.revisions.find(revision => revision.isHead);
    if (!head) failed({ status: 'unavailable', reason: 'invalid_response' }, 'history');
    const file = await keep.client.read(target);
    const revisions = history.value.revisions.length;
    if (file.status === 'not_found') return { kind: 'trashed', head, text: '', revisions };
    if (file.status !== 'ok') failed(file, 'read');
    if (file.value.head.revisionId === head.revisionId)
      return { kind: 'active', head, text: file.value.text, revisions };
  }
  throw new PersonalMemoryConflict();
}

export async function readKeepMemory(keep: Keep): Promise<PersonalMemory> {
  const profile = await readKeepProfile(keep);
  return { content: profile.kind === 'active' ? profile.text : '', revision: keepRevision(profile) };
}

export async function readKeepMemoryState(keep: Keep) {
  return keepMemoryState(await readKeepProfile(keep));
}

export function keepMemoryState(profile: KeepProfile) {
  return {
    content: profile.kind === 'active' ? profile.text : '',
    revision: keepRevision(profile),
    history: {
      trashed: profile.kind === 'trashed',
      undo: profile.kind === 'trashed' || (profile.kind === 'active' && profile.revisions > 1),
    },
  };
}

async function current(keep: Keep, expectedRevision: number) {
  const profile = await readKeepProfile(keep);
  if (keepRevision(profile) !== expectedRevision) throw new PersonalMemoryConflict();
  return profile;
}

async function restore(keep: Keep) {
  const restored = await keep.client.restore({ scope: keep.scope, path: keepProfilePath });
  if (restored.status !== 'ok') failed(restored, 'restore');
  return restored.value;
}

export async function replaceKeepMemory(keep: Keep, nextContent: string, expectedRevision: number) {
  const normalized = nextContent.trim() ? nextContent : '';
  const profile = await current(keep, expectedRevision);
  const previous = profile.kind === 'active' ? profile.text : '';
  if (!normalized) {
    if (profile.kind !== 'active') return { previous, memory: { content: '', revision: expectedRevision } };
    const deleted = await keep.client.delete({
      scope: keep.scope,
      path: keepProfilePath,
      expectedRevisionId: profile.head.revisionId,
    });
    if (deleted.status !== 'ok') failed(deleted, 'delete');
    return { previous, memory: { content: '', revision: keepRevision({ ...profile, kind: 'trashed' }) } };
  }
  if (profile.kind === 'active' && profile.text === normalized)
    return { previous, memory: { content: normalized, revision: expectedRevision } };
  const expectedRevisionId =
    profile.kind === 'empty'
      ? undefined
      : profile.kind === 'trashed'
        ? (await restore(keep)).head.revisionId
        : profile.head.revisionId;
  const idempotencyKey = randomUUID();
  const written = await once(() =>
    keep.client.write({
      scope: keep.scope,
      path: keepProfilePath,
      text: normalized,
      ...(expectedRevisionId === undefined ? {} : { expectedRevisionId }),
      idempotencyKey,
    }),
  );
  if (written.status !== 'ok') {
    if (profile.kind === 'trashed' && expectedRevisionId !== undefined)
      await keep.client.delete({ scope: keep.scope, path: keepProfilePath, expectedRevisionId });
    failed(written, 'write');
  }
  return { previous, memory: await readKeepMemory(keep) };
}

export async function undoKeepMemory(keep: Keep, expectedRevision: number) {
  const profile = await current(keep, expectedRevision);
  if (profile.kind === 'empty') throw new PersonalMemoryConflict();
  if (profile.kind === 'trashed') await restore(keep);
  else {
    const undone = await keep.client.undo({
      scope: keep.scope,
      path: keepProfilePath,
      expectedRevisionId: profile.head.revisionId,
    });
    if (undone.status !== 'ok') failed(undone, 'undo');
  }
  return { previous: profile.kind === 'active' ? profile.text : '', memory: await readKeepMemory(keep) };
}

export async function forgetKeepMemory(keep: Keep, expectedRevision: number, text?: string) {
  const profile = await current(keep, expectedRevision);
  if (profile.kind === 'empty') return { previous: '', memory: { content: '', revision: 0 } };
  const forgotten = await keep.client.forget({
    scope: keep.scope,
    path: keepProfilePath,
    ...(text === undefined ? {} : { text }),
  });
  if (forgotten.status !== 'ok') failed(forgotten, 'forget');
  return { previous: profile.kind === 'active' ? profile.text : '', memory: await readKeepMemory(keep) };
}
