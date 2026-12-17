import { randomBytes, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import {
  AccessDenied,
  type AuthorizationTransaction,
  currentMember,
  type HumanActor,
  lockAndResolvePrincipal,
  remoteSourceCheckDeadline,
} from '@tulipfarm/access';
import type { IntegrationKeyring } from '@tulipfarm/integrations';
import {
  hasMemberIdentities,
  identityProviders,
  observeExternalHandle,
} from '@tulipfarm/integrations/member-identities';
import { TokenPlanError } from '@tulipfarm/integrations/token-plans';
import { qualified, type createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import {
  accountSchema,
  accountStateSchema,
  callbackSchema,
  GitHubAccountError,
  GitHubCredentialRejected,
  identitySchema,
  scopesSchema,
  uuidSchema,
} from './contracts.ts';
import {
  authorizationUrl,
  configurationHash,
  configurationSchema,
  exchange,
  hash,
  identity,
  refresh,
  type Configuration,
} from './provider.ts';
import { credentialCipher } from './credentials.ts';
import { chatUseFilter } from './selection.ts';
import { watchIntegrationRecommendations, type DefaultKnowledgeHook } from '@tulipfarm/integrations/authorization';
import { githubRecommendations } from './recommendations.ts';

export { githubConfiguration } from './provider.ts';
export { GitHubAccountError, GitHubCredentialRejected } from './contracts.ts';
export type AccountRuntime = Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
export const githubCompatibility = commonCompatibility;
const rowSchema = z.object({
  id: z.uuid(),
  owner_membership_id: z.uuid(),
  generation: z.number().int().positive(),
  state: accountStateSchema,
  config_hash: z.string(),
  identity: identitySchema.nullable(),
  scopes: scopesSchema,
  credential: z.unknown(),
  expires_at: z.date().nullable(),
  refresh_credential: z.unknown(),
  access_expires_at: z.date().nullable(),
  use_for_chat: z.boolean().default(true),
  use_for_coding: z.boolean().default(true),
  primary_for_knowledge: z.boolean().default(false),
  created_at: z.date().optional(),
});
type Row = z.infer<typeof rowSchema>;
const defaultIdentitySyncIntervalMs = 6 * 60 * 60 * 1000;
const attemptSchema = z.object({
  account_id: z.uuid(),
  generation: z.number().int().positive(),
  verifier: z.unknown(),
});
const relation = (tx: AuthorizationTransaction, name: string) => qualified(tx.schema, `tf_github_${name}`);
const hasAccountUses = (tx: object) => chatUseFilter(tx) !== '';
export type CodingAccount = { accountId: string; login: string; githubUserId: string };
export type GitHubCredential = {
  accessToken: string;
  accountId: string;
  membershipId: string;
  generation: number;
  identity: z.infer<typeof identitySchema>;
  scopes: string[];
  app?: true;
};

export function createGitHubAccounts(options: {
  runtime: AccountRuntime;
  configuration: Configuration | null;
  keyring: IntegrationKeyring | null;
  installUrl?: string | null;
  fetcher?: typeof fetch;
  defaultKnowledge?: DefaultKnowledgeHook;
  identitySyncIntervalMs?: number;
  now?: () => number;
}) {
  const configuration = options.configuration === null ? null : configurationSchema.parse(options.configuration);
  if (configuration && !options.keyring) throw new Error('GitHub credentials require an encryption keyring');
  const cipher = options.keyring ? credentialCipher(options.keyring) : null;
  const fetcher = options.fetcher ?? fetch;
  const identitySyncIntervalMs = options.identitySyncIntervalMs ?? defaultIdentitySyncIntervalMs;
  const now = options.now ?? Date.now;
  const syncedAt = new Map<string, number>();
  const syncKey = (workspaceId: string, row: Pick<Row, 'id' | 'generation'>) =>
    `${workspaceId}:${row.id}:${row.generation}`;
  const markSynced = (workspaceId: string, row: Pick<Row, 'id' | 'generation'>) => {
    const key = syncKey(workspaceId, row);
    if (syncedAt.size >= 10000 && !syncedAt.has(key)) {
      const oldest = syncedAt.keys().next().value;
      if (oldest !== undefined) syncedAt.delete(oldest);
    }
    syncedAt.set(key, now());
  };
  async function fetchIdentity(accessToken: string): Promise<z.infer<typeof identitySchema> | null> {
    try {
      return await identity(accessToken, fetcher);
    } catch {
      return null;
    }
  }
  const binding = (workspaceId: string, row: Row, purpose: 'token' | 'pkce' | 'refresh') => ({
    workspaceId,
    accountId: row.id,
    membershipId: row.owner_membership_id,
    generation: row.generation,
    purpose,
  });
  function enabled() {
    if (!configuration || !cipher) throw new GitHubAccountError('account-disabled');
    return { configuration, cipher };
  }
  async function authorized<T>(
    workspaceId: string,
    principal: string | HumanActor,
    operation: (tx: AuthorizationTransaction, actor: HumanActor) => Promise<T>,
    mode: 'read' | 'write' = 'read',
  ) {
    return options.runtime.transaction(uuidSchema.parse(workspaceId), githubCompatibility, async tx => {
      const actor = await lockAndResolvePrincipal(tx, principal, mode);
      await currentMember(tx, actor);
      return operation(tx, actor);
    });
  }
  async function load(tx: AuthorizationTransaction, actor: HumanActor, id: string, lock = true) {
    const row = rowSchema
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT * FROM ${relation(tx, 'accounts')} WHERE id=$1 AND owner_membership_id=$2 ${lock ? 'FOR UPDATE' : ''}`,
            [uuidSchema.parse(id), actor.membershipId],
          )
        ).rows[0],
      );
    if (!row) throw new AccessDenied();
    return row;
  }
  function metadata(row: Row) {
    const expired = row.expires_at !== null && row.expires_at.getTime() <= Date.now();
    const changed = configuration !== null && row.config_hash !== configurationHash(configuration);
    return accountSchema.parse({
      id: row.id,
      state: row.state === 'active' && (expired || changed) ? 'reconnect-required' : row.state,
      configured: configuration !== null,
      identity: row.identity,
      generation: row.generation,
      scopes: row.scopes,
      useForChat: row.use_for_chat,
      useForCoding: row.use_for_coding,
      primaryForKnowledge: row.primary_for_knowledge,
    });
  }
  async function audit(tx: AuthorizationTransaction, actor: HumanActor, id: string, operation: string) {
    await tx.client.query(
      `INSERT INTO ${qualified(tx.schema, 'tf_audit_events')} (id,actor_id,operation,subject_id) VALUES ($1,$2,$3,$4)`,
      [randomUUID(), actor.membershipId, `github-account.${operation}`, id],
    );
  }
  async function settlePrimary(tx: AuthorizationTransaction, membershipId: string) {
    if (!hasAccountUses(tx)) return;
    await tx.client.query(
      `UPDATE ${relation(tx, 'accounts')} SET primary_for_knowledge=true
        WHERE id=(SELECT id FROM ${relation(tx, 'accounts')} WHERE owner_membership_id=$1 AND state='active' AND identity IS NOT NULL
                   ORDER BY created_at,id LIMIT 1)
          AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'accounts')} WHERE owner_membership_id=$1 AND primary_for_knowledge)`,
      [membershipId],
    );
  }
  async function reserve(workspaceId: string, userId: string, sessionId: string, existingId?: string) {
    workspaceId = uuidSchema.parse(workspaceId);
    const { configuration, cipher } = enabled();
    const state = `${workspaceId}.${randomBytes(32).toString('base64url')}`;
    const verifier = randomBytes(32).toString('base64url');
    return authorized(
      workspaceId,
      userId,
      async (tx, actor) => {
        let id: string = randomUUID();
        const reusable = existingId
          ? undefined
          : z
              .object({ id: uuidSchema })
              .optional()
              .parse(
                (
                  await tx.client.query(
                    `SELECT id FROM ${relation(tx, 'accounts')} WHERE owner_membership_id=$1 AND identity IS NULL AND state='disconnected' ORDER BY created_at,id LIMIT 1 FOR UPDATE`,
                    [actor.membershipId],
                  )
                ).rows[0],
              );
        const accountId = existingId ?? reusable?.id;
        if (accountId) {
          const row = await load(tx, actor, accountId);
          id = row.id;
          const recommendations = await watchIntegrationRecommendations(tx, id, () => githubRecommendations(tx, id));
          await tx.client.query(
            `UPDATE ${relation(tx, 'accounts')} SET generation=generation+1,state='authorizing',credential=NULL,refresh_credential=NULL,access_expires_at=NULL,expires_at=NULL,config_hash=$2 WHERE id=$1`,
            [id, configurationHash(configuration)],
          );
          await recommendations();
        } else {
          const counts = z
            .object({ total: z.number(), owned: z.number() })
            .parse(
              (
                await tx.client.query(
                  `SELECT count(*)::integer AS total, count(*) FILTER (WHERE owner_membership_id=$1)::integer AS owned FROM ${relation(tx, 'accounts')}`,
                  [actor.membershipId],
                )
              ).rows[0],
            );
          if (counts.total >= 100 || counts.owned >= 20) throw new GitHubAccountError('account-limit-reached');
          await tx.client.query(
            `INSERT INTO ${relation(tx, 'accounts')} (id,owner_membership_id,state,config_hash) VALUES ($1,$2,'authorizing',$3)`,
            [id, actor.membershipId, configurationHash(configuration)],
          );
        }
        const row = await load(tx, actor, id);
        const encrypted = cipher.encrypt(binding(workspaceId, row, 'pkce'), verifier);
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'account_attempts')} (account_id,generation,state_hash,session_hash,membership_id,state,verifier,expires_at)
        VALUES ($1,$2,$3,$4,$5,'reserved',$6,clock_timestamp()+interval '10 minutes')
        ON CONFLICT (account_id) DO UPDATE SET generation=EXCLUDED.generation,state_hash=EXCLUDED.state_hash,session_hash=EXCLUDED.session_hash,membership_id=EXCLUDED.membership_id,state='reserved',verifier=EXCLUDED.verifier,expires_at=EXCLUDED.expires_at`,
          [id, row.generation, hash(state), hash(z.string().min(1).parse(sessionId)), actor.membershipId, encrypted],
        );
        await audit(tx, actor, id, existingId ? 'reconnect' : 'begin');
        return { accountId: id, url: authorizationUrl(configuration, state, verifier) };
      },
      'write',
    );
  }
  async function invalidate(workspaceId: string, row: Row) {
    await options.runtime.transaction(workspaceId, githubCompatibility, async tx => {
      await tx.client.query(
        `UPDATE ${relation(tx, 'accounts')} SET state=CASE WHEN identity IS NULL THEN 'disconnected' ELSE 'reconnect-required' END,credential=NULL,refresh_credential=NULL,access_expires_at=NULL,expires_at=NULL WHERE id=$1 AND generation=$2 AND state='authorizing'`,
        [row.id, row.generation],
      );
      await tx.client.query(
        `UPDATE ${relation(tx, 'account_attempts')} SET state='consumed',verifier=NULL WHERE account_id=$1 AND generation=$2`,
        [row.id, row.generation],
      );
    });
  }
  const accounts = {
    async list(workspaceId: string, userId: string) {
      return authorized(workspaceId, userId, async (tx, actor) => ({
        configured: configuration !== null,
        installUrl: options.installUrl ?? null,
        accounts: z
          .array(rowSchema)
          .max(20)
          .parse(
            (
              await tx.client.query(
                `SELECT * FROM ${relation(tx, 'accounts')} WHERE owner_membership_id=$1 ORDER BY created_at,id LIMIT 21`,
                [actor.membershipId],
              )
            ).rows,
          )
          .map(metadata),
      }));
    },
    async status(workspaceId: string, userId: string, id: string) {
      return authorized(workspaceId, userId, async (tx, actor) => metadata(await load(tx, actor, id)));
    },
    begin(workspaceId: string, userId: string, sessionId: string) {
      return reserve(workspaceId, userId, sessionId);
    },
    reconnect(workspaceId: string, userId: string, sessionId: string, id: string) {
      return reserve(workspaceId, userId, sessionId, id);
    },
    async complete(input: unknown, sessionId: string, userId: string) {
      const callback = callbackSchema.parse(input);
      const workspaceId = uuidSchema.parse(callback.state.slice(0, 36));
      const { configuration, cipher } = enabled();
      const prepared = await authorized(workspaceId, userId, async (tx, actor) => {
        const attempt = attemptSchema
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT * FROM ${relation(tx, 'account_attempts')} WHERE state_hash=$1 AND session_hash=$2 AND membership_id=$3 AND state='reserved' AND expires_at>clock_timestamp()`,
                [hash(callback.state), hash(sessionId), actor.membershipId],
              )
            ).rows[0],
          );
        if (!attempt) throw new AccessDenied();
        const row = await load(tx, actor, attempt.account_id);
        if (
          row.generation !== attempt.generation ||
          row.state !== 'authorizing' ||
          row.config_hash !== configurationHash(configuration)
        )
          throw new GitHubAccountError('account-conflict');
        const claimed = await tx.client.query(
          `UPDATE ${relation(tx, 'account_attempts')} SET state=$4,verifier=NULL WHERE account_id=$1 AND generation=$2 AND state_hash=$3 AND state='reserved' AND expires_at>clock_timestamp() RETURNING account_id`,
          [row.id, row.generation, hash(callback.state), 'code' in callback ? 'exchanging' : 'consumed'],
        );
        if (!claimed.rowCount) throw new GitHubAccountError('account-conflict');
        if (!('code' in callback)) {
          await tx.client.query(
            `UPDATE ${relation(tx, 'accounts')} SET state=CASE WHEN identity IS NULL THEN 'disconnected' ELSE 'reconnect-required' END WHERE id=$1`,
            [row.id],
          );
          await audit(tx, actor, row.id, 'authorization-denied');
          return null;
        }
        return { row, actor, verifier: cipher.decrypt(binding(workspaceId, row, 'pkce'), attempt.verifier) };
      });
      if (!prepared || !('code' in callback)) throw new GitHubAccountError('account-authorization-denied');
      try {
        const token = await exchange(configuration, callback.code, prepared.verifier, fetcher);
        const who = await identity(token.accessToken, fetcher);
        const publicValues = JSON.stringify({ who, scopes: token.scopes });
        const secrets = [
          token.accessToken,
          configuration.clientSecret,
          callback.code,
          callback.state,
          prepared.verifier,
        ];
        if (
          secrets
            .flatMap(secret => [
              secret,
              Buffer.from(secret).toString('base64'),
              Buffer.from(secret).toString('base64url'),
            ])
            .some(secret => publicValues.includes(secret))
        )
          throw new GitHubAccountError('account-unavailable');
        if (prepared.row.identity && prepared.row.identity.id !== who.id)
          throw new GitHubAccountError('account-conflict');
        const automatic = prepared.row.identity === null ? options.defaultKnowledge : undefined;
        let intent: string | null = null;
        const completed = await authorized(workspaceId, prepared.actor, async (tx, actor) => {
          const row = await load(tx, actor, prepared.row.id);
          if (row.generation !== prepared.row.generation || row.state !== 'authorizing')
            throw new GitHubAccountError('account-conflict');
          const credential = cipher.encrypt(binding(workspaceId, row, 'token'), token.accessToken);
          const refreshCredential = token.refreshToken
            ? cipher.encrypt(binding(workspaceId, row, 'refresh'), token.refreshToken)
            : null;
          const recommendations = await watchIntegrationRecommendations(tx, row.id, () =>
            githubRecommendations(tx, row.id),
          );
          await tx.client.query(
            `UPDATE ${relation(tx, 'accounts')} SET state='active',identity=$2,scopes=$3,credential=$4,refresh_credential=$6,access_expires_at=CASE WHEN $6::jsonb IS NULL OR $5::integer IS NULL THEN NULL ELSE clock_timestamp()+$5*interval '1 second' END,expires_at=CASE WHEN COALESCE($7::integer,$5::integer) IS NULL THEN NULL ELSE clock_timestamp()+COALESCE($7::integer,$5::integer)*interval '1 second' END WHERE id=$1`,
            [row.id, who, token.scopes, credential, token.expiresIn, refreshCredential, token.refreshExpiresIn],
          );
          if (hasMemberIdentities(tx)) {
            await observeExternalHandle(tx, {
              provider: 'github',
              scope: identityProviders.github.defaultScope,
              externalId: who.id,
              handle: who.login,
              priorHandle: row.identity?.login ?? null,
              source: 'oauth',
            });
          }
          await tx.client.query(
            `UPDATE ${relation(tx, 'account_attempts')} SET state='consumed',verifier=NULL WHERE account_id=$1 AND generation=$2`,
            [row.id, row.generation],
          );
          await audit(tx, actor, row.id, 'connected');
          await settlePrimary(tx, actor.membershipId);
          await recommendations();
          if (automatic && row.identity === null) {
            const recorded = await automatic.record(tx, {
              product: 'github',
              membershipId: actor.membershipId,
              accountKey: row.id,
              accountLabel: who.login,
              githubUserId: who.id,
            });
            if (recorded.created) intent = recorded.intentId;
          }
          return { workspaceId, account: metadata(await load(tx, actor, row.id)) };
        });
        markSynced(workspaceId, prepared.row);
        if (automatic && intent) automatic.started?.(workspaceId, [intent]);
        return completed;
      } catch {
        await invalidate(workspaceId, prepared.row);
        throw new GitHubAccountError('account-reconnect-required');
      }
    },
    async disconnect(workspaceId: string, userId: string, id: string) {
      return authorized(
        workspaceId,
        userId,
        async (tx, actor) => {
          const row = await load(tx, actor, id);
          if (row.state !== 'disconnected') {
            const recommendations = await watchIntegrationRecommendations(tx, row.id, () =>
              githubRecommendations(tx, row.id),
            );
            await tx.client.query(
              `UPDATE ${relation(tx, 'accounts')} SET state='disconnected',generation=generation+1,credential=NULL,refresh_credential=NULL,access_expires_at=NULL,expires_at=NULL${hasAccountUses(tx) ? ',primary_for_knowledge=false' : ''} WHERE id=$1`,
              [row.id],
            );
            await settlePrimary(tx, actor.membershipId);
            await tx.client.query(
              `UPDATE ${relation(tx, 'account_attempts')} SET state='consumed',verifier=NULL WHERE account_id=$1`,
              [row.id],
            );
            const connections = qualified(tx.schema, 'tf_subscription_connections');
            await tx.client.query(
              `DELETE FROM ${qualified(tx.schema, 'tf_subscription_grants')} WHERE connection_id IN (SELECT id FROM ${connections} WHERE github_account_id=$1)`,
              [row.id],
            );
            await tx.client.query(
              `UPDATE ${connections} SET state='signed-out',github_account_id=NULL,models=NULL,models_fetched_at=NULL,updated_at=clock_timestamp() WHERE github_account_id=$1`,
              [row.id],
            );
            await audit(tx, actor, row.id, 'disconnect');
            await recommendations();
          }
          return { account: metadata(await load(tx, actor, id)), providerRevocation: 'manual-required' as const };
        },
        'write',
      );
    },
    async setUses(
      workspaceId: string,
      userId: string,
      id: string,
      uses: { chat?: boolean | undefined; coding?: boolean | undefined; primaryForKnowledge?: true | undefined },
    ) {
      await authorized(
        workspaceId,
        userId,
        async (tx, actor) => {
          const row = await load(tx, actor, id);
          if (row.state === 'disconnected' || row.identity === null)
            throw new GitHubAccountError('account-reconnect-required');
          if (!hasAccountUses(tx)) throw new GitHubAccountError('account-unavailable');
          const sets = [
            ...(uses.chat === undefined ? [] : [`use_for_chat=${uses.chat ? 'true' : 'false'}`]),
            ...(uses.coding === undefined ? [] : [`use_for_coding=${uses.coding ? 'true' : 'false'}`]),
          ];
          if (sets.length)
            await tx.client.query(`UPDATE ${relation(tx, 'accounts')} SET ${sets.join(',')} WHERE id=$1`, [row.id]);
          if (uses.primaryForKnowledge && !row.primary_for_knowledge) {
            await tx.client.query(
              `UPDATE ${relation(tx, 'accounts')} SET primary_for_knowledge=false WHERE owner_membership_id=$1 AND primary_for_knowledge`,
              [actor.membershipId],
            );
            await tx.client.query(`UPDATE ${relation(tx, 'accounts')} SET primary_for_knowledge=true WHERE id=$1`, [
              row.id,
            ]);
          }
          await audit(tx, actor, row.id, 'uses');
        },
        'write',
      );
      return accounts.list(workspaceId, userId);
    },
    async codingAccount(
      workspaceId: string,
      principal: string | HumanActor,
      login?: string | null,
    ): Promise<CodingAccount | null> {
      return authorized(workspaceId, principal, async (tx, actor) => {
        const rows = z
          .array(rowSchema)
          .max(20)
          .parse(
            (
              await tx.client.query(
                `SELECT * FROM ${relation(tx, 'accounts')} WHERE owner_membership_id=$1 AND state<>'disconnected' AND identity IS NOT NULL ORDER BY created_at,id LIMIT 21`,
                [actor.membershipId],
              )
            ).rows,
          )
          .filter(item => item.use_for_coding);
        const row = login
          ? rows.find(item => item.identity?.login.toLowerCase() === login.toLowerCase())
          : (rows.find(item => item.state === 'active') ?? rows[0]);
        if (!row?.identity) return null;
        return { accountId: row.id, login: row.identity.login, githubUserId: row.identity.id };
      });
    },
    async withCredential<T>(
      workspaceId: string,
      principal: string | HumanActor,
      id: string,
      operation: (credential: GitHubCredential, tx: AuthorizationTransaction) => Promise<T>,
      expectedGeneration?: number,
      beforeAccount?: (tx: AuthorizationTransaction, actor: HumanActor) => Promise<void>,
      shared = false,
    ): Promise<T> {
      workspaceId = uuidSchema.parse(workspaceId);
      const { configuration, cipher } = enabled();
      const staleAccess = (row: Row, margin: number) =>
        row.refresh_credential !== null &&
        row.access_expires_at !== null &&
        row.access_expires_at.getTime() <= Date.now() + margin;
      const reject = async (tx: AuthorizationTransaction, actor: HumanActor, read: Row) => {
        const row = await load(tx, actor, read.id);
        if (row.generation !== read.generation || !isDeepStrictEqual(row.credential, read.credential))
          return { kind: 'retry' as const };
        const recommendations = await watchIntegrationRecommendations(tx, row.id, () =>
          githubRecommendations(tx, row.id),
        );
        await tx.client.query(
          `UPDATE ${relation(tx, 'accounts')} SET state='reconnect-required',generation=generation+1,credential=NULL,refresh_credential=NULL,access_expires_at=NULL,expires_at=NULL WHERE id=$1`,
          [row.id],
        );
        await audit(tx, actor, row.id, 'credential-rejected');
        await recommendations();
        return { kind: 'rejected' as const };
      };
      const revoke = (row: Row) => authorized(workspaceId, principal, (tx, actor) => reject(tx, actor, row), 'write');
      const available = (row: Row) =>
        row.state === 'active' &&
        row.identity !== null &&
        (expectedGeneration === undefined || row.generation === expectedGeneration);
      const staleIdentity = (row: Row) => {
        if (row.refresh_credential !== null) return false;
        const last = syncedAt.get(syncKey(workspaceId, row)) ?? row.created_at?.getTime() ?? 0;
        return now() - last >= identitySyncIntervalMs;
      };
      const renew = async () => {
        const prepared = await authorized(workspaceId, principal, async (tx, actor) => {
          const row = await load(tx, actor, id, false);
          if (!available(row) || !row.refresh_credential) throw new GitHubAccountError('account-reconnect-required');
          if (!staleAccess(row, 30 * 60 * 1000)) return { kind: 'fresh' as const };
          return {
            kind: 'refresh' as const,
            row,
            refreshToken: cipher.decrypt(binding(workspaceId, row, 'refresh'), row.refresh_credential),
          };
        });
        if (prepared.kind === 'fresh') return { kind: 'renewed' as const };
        let renewed: Awaited<ReturnType<typeof refresh>>;
        try {
          renewed = await refresh(configuration, prepared.refreshToken, fetcher, remoteSourceCheckDeadline());
        } catch (error) {
          if (error instanceof GitHubCredentialRejected) return revoke(prepared.row);
          throw error;
        }
        const outcome = await authorized(workspaceId, principal, async (tx, actor) => {
          const current = await load(tx, actor, id);
          if (!available(current) || !current.refresh_credential)
            throw new GitHubAccountError('account-reconnect-required');
          if (
            current.generation !== prepared.row.generation ||
            current.refresh_credential !== prepared.row.refresh_credential
          ) {
            if (!staleAccess(current, 30 * 60 * 1000)) return { kind: 'renewed' as const };
            throw new GitHubAccountError('account-reconnect-required');
          }
          await tx.client.query(
            `UPDATE ${relation(tx, 'accounts')} SET credential=$2,refresh_credential=$3,access_expires_at=clock_timestamp()+$4*interval '1 second',expires_at=clock_timestamp()+$5*interval '1 second' WHERE id=$1`,
            [
              current.id,
              cipher.encrypt(binding(workspaceId, current, 'token'), renewed.accessToken),
              cipher.encrypt(binding(workspaceId, current, 'refresh'), renewed.refreshToken),
              renewed.expiresIn,
              renewed.refreshExpiresIn,
            ],
          );
          return { kind: 'renewed' as const, identity: { row: current, accessToken: renewed.accessToken } };
        });
        if (outcome.kind === 'renewed' && outcome.identity)
          await syncIdentity(outcome.identity.row, outcome.identity.accessToken);
        return outcome;
      };
      const syncIdentity = async (row: Row, accessToken: string) => {
        const who = await fetchIdentity(accessToken);
        if (!who) return;
        if (row.identity && who.id === row.identity.id && who.login !== row.identity.login) {
          await authorized(workspaceId, principal, async (tx, actor) => {
            const current = await load(tx, actor, id);
            if (
              !available(current) ||
              current.generation !== row.generation ||
              !current.identity ||
              current.identity.id !== who.id ||
              current.identity.login === who.login
            )
              return;
            await tx.client.query(`UPDATE ${relation(tx, 'accounts')} SET identity=$2 WHERE id=$1`, [current.id, who]);
            if (hasMemberIdentities(tx)) {
              await observeExternalHandle(tx, {
                provider: 'github',
                scope: identityProviders.github.defaultScope,
                externalId: who.id,
                handle: who.login,
                priorHandle: current.identity.login,
                source: 'oauth',
              });
            }
          });
        }
        markSynced(workspaceId, row);
      };
      let renewals = 0;
      let synced = false;
      for (;;) {
        const attempt = await authorized(workspaceId, principal, async (tx, actor) => {
          await beforeAccount?.(tx, actor);
          const row = await load(tx, actor, id, !shared);
          if (!available(row)) throw new GitHubAccountError('account-reconnect-required');
          if (
            row.config_hash !== configurationHash(configuration) ||
            (row.expires_at && row.expires_at.getTime() <= Date.now())
          )
            return { kind: 'reject' as const, row };
          if (renewals === 0 && staleAccess(row, 30 * 60 * 1000)) return { kind: 'renew' as const };
          const accessToken = cipher.decrypt(binding(workspaceId, row, 'token'), row.credential);
          if (!synced && staleIdentity(row)) return { kind: 'sync-identity' as const, row, accessToken };
          try {
            return {
              kind: 'success' as const,
              value: await operation(
                {
                  accessToken,
                  accountId: row.id,
                  membershipId: actor.membershipId,
                  generation: row.generation,
                  identity: row.identity!,
                  scopes: row.scopes,
                },
                tx,
              ),
            };
          } catch (error) {
            if (error instanceof GitHubCredentialRejected) return { kind: 'reject' as const, row };
            throw error;
          }
        });
        const result = attempt.kind === 'reject' ? await revoke(attempt.row) : attempt;
        if (result.kind === 'sync-identity') {
          synced = true;
          await syncIdentity(result.row, result.accessToken);
          continue;
        }
        if (result.kind === 'renew') {
          renewals++;
          if ((await renew()).kind !== 'renewed') throw new GitHubAccountError('account-reconnect-required');
          continue;
        }
        if (result.kind === 'rejected' || (result.kind === 'retry' && renewals > 0))
          throw new GitHubAccountError('account-reconnect-required');
        if (result.kind === 'retry') {
          renewals++;
          continue;
        }
        return result.value;
      }
    },
    async withReadCredential<T>(
      workspaceId: string,
      principal: string | HumanActor,
      id: string,
      operation: (credential: GitHubCredential) => Promise<T>,
      expectedGeneration?: number,
      requireAccess?: (tx: AuthorizationTransaction, actor: HumanActor) => Promise<void>,
    ): Promise<T> {
      let credential = await accounts.withCredential(
        workspaceId,
        principal,
        id,
        async credential => credential,
        expectedGeneration,
        requireAccess,
        true,
      );
      const actor: HumanActor = {
        kind: 'human',
        userId: typeof principal === 'string' ? principal : principal.userId,
        membershipId: credential.membershipId,
      };
      const replaced = Symbol('replaced');
      for (let attempt = 0; ; attempt++) {
        const used = credential;
        let outcome: { kind: 'success'; value: T } | { kind: 'failure'; error: unknown };
        try {
          outcome = { kind: 'success', value: await operation(used) };
        } catch (error) {
          outcome = { kind: 'failure', error };
        }
        const result = await accounts.withCredential(
          workspaceId,
          actor,
          id,
          async current => {
            if (outcome.kind === 'success') return outcome.value;
            if (outcome.error instanceof GitHubCredentialRejected && current.accessToken !== used.accessToken) {
              if (attempt > 0) throw new GitHubAccountError('account-unavailable');
              credential = current;
              return replaced;
            }
            throw outcome.error;
          },
          used.generation,
          requireAccess,
          true,
        );
        if (result !== replaced) return result as T;
      }
    },
    async memberAccessToken(workspaceId: string, membershipId: string, id: string) {
      try {
        const actor = await options.runtime.transaction(
          uuidSchema.parse(workspaceId),
          githubCompatibility,
          async tx => {
            const member = z
              .object({ user_id: z.string() })
              .optional()
              .parse(
                (
                  await tx.client.query(
                    `SELECT user_id FROM ${qualified(tx.schema, 'tf_memberships')} WHERE id=$1 AND removed_at IS NULL`,
                    [uuidSchema.parse(membershipId)],
                  )
                ).rows[0],
              );
            if (!member) throw new GitHubAccountError('account-reconnect-required');
            return { kind: 'human' as const, userId: member.user_id, membershipId };
          },
        );
        return await accounts.withCredential(
          workspaceId,
          actor,
          id,
          async credential => credential.accessToken,
          undefined,
          undefined,
          true,
        );
      } catch (error) {
        if (
          error instanceof AccessDenied ||
          (error instanceof GitHubAccountError && error.code === 'account-reconnect-required')
        )
          throw new TokenPlanError('copilot', 'reconnect-required');
        throw new TokenPlanError('copilot', 'unavailable');
      }
    },
    async requireUsable(workspaceId: string, principal: string | HumanActor, id: string, expectedGeneration: number) {
      const { configuration } = enabled();
      await authorized(workspaceId, principal, async (tx, actor) => {
        const row = await load(tx, actor, id, false);
        if (
          row.state !== 'active' ||
          row.identity === null ||
          row.generation !== expectedGeneration ||
          row.config_hash !== configurationHash(configuration) ||
          (row.expires_at && row.expires_at.getTime() <= Date.now())
        )
          throw new GitHubAccountError('account-reconnect-required');
      });
    },
  };
  return accounts;
}
