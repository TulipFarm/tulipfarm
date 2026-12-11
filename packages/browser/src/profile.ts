import { z } from 'zod';
import { currentMember, resolveHuman, type AuthorizationTransaction, type HumanActor } from '@tulipfarm/access';
import { compactEnvelopeSchema, decrypt, encryptCompact, type Keyring } from '@tulipfarm/keyring';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import {
  browserSiteOf,
  browserSiteSchema,
  browserSiteStateSchema,
  siteIncludes,
  type BrowserSiteState,
} from './contracts.ts';
import {
  browserLoginKeyringSchema,
  type BrowserLoginKeyring,
  type BrowserLoginsPrincipal,
  type BrowserLoginsRuntime,
  type MemberBrowserProfileSummary,
} from './logins.ts';

export const MAX_BROWSER_PROFILE_BYTES = 16 * 1024 * 1024;

export type LoadedMemberBrowserProfile = {
  state: BrowserSiteState;
  version: number;
};

export type MemberBrowserProfileOptions = {
  runtime: BrowserLoginsRuntime;
  keyring: BrowserLoginKeyring | (() => BrowserLoginKeyring);
  now?: () => Date;
};

function emptyProfileSummary(): MemberBrowserProfileSummary {
  return { sites: [], savedAt: null };
}

const timestamp = z.union([z.date(), z.string()]).transform(value => new Date(value).toISOString());
const rowSchema = z.object({
  membership_id: z.uuid(),
  state: z.unknown(),
  sites: z.array(z.string()),
  version: z.number().int(),
  saved_at: timestamp,
});
const summaryRowSchema = z.object({
  sites: z.array(z.string()),
  saved_at: timestamp,
});

function originHostname(origin: string): string | null {
  try {
    return new URL(origin).hostname;
  } catch {
    return null;
  }
}

export function profileSitesOf(state: BrowserSiteState): string[] {
  const raw = new Set<string>();
  for (const cookie of state.cookies) {
    const parsed = browserSiteSchema.safeParse(cookie.domain.replace(/^\./, ''));
    if (parsed.success) raw.add(parsed.data);
  }
  for (const entry of state.origins) {
    if (!entry.localStorage.length) continue;
    const site = browserSiteOf(entry.origin);
    if (site) raw.add(site);
  }
  const sorted = [...raw].sort();
  return sorted.filter(site => !sorted.some(other => other !== site && site.endsWith(`.${other}`)));
}

export function filterProfileState(state: BrowserSiteState, excludeSites: readonly string[]): BrowserSiteState {
  if (!excludeSites.length) return state;
  const excluded = (host: string) => excludeSites.some(site => siteIncludes(site, host));
  return {
    cookies: state.cookies.filter(cookie => !excluded(cookie.domain)),
    origins: state.origins.filter(entry => {
      const host = originHostname(entry.origin);
      return host === null || !excluded(host);
    }),
  };
}

export function extractSiteState(state: BrowserSiteState, site: string): BrowserSiteState {
  const normalized = browserSiteSchema.parse(site);
  return {
    cookies: state.cookies.filter(cookie => siteIncludes(normalized, cookie.domain)),
    origins: state.origins.filter(entry => {
      const host = originHostname(entry.origin);
      return host !== null && siteIncludes(normalized, host);
    }),
  };
}

export function mergePreservedSites(
  next: BrowserSiteState,
  previous: BrowserSiteState,
  preserveSites: readonly string[],
): BrowserSiteState {
  if (!preserveSites.length) return next;
  const preserved = (host: string) => preserveSites.some(site => siteIncludes(site, host));
  const keptCookies = previous.cookies.filter(cookie => preserved(cookie.domain));
  const keptOrigins = previous.origins.filter(entry => {
    const host = originHostname(entry.origin);
    return host !== null && preserved(host);
  });
  if (!keptCookies.length && !keptOrigins.length) return next;
  return {
    cookies: [...next.cookies, ...keptCookies],
    origins: [...next.origins, ...keptOrigins],
  };
}

function associatedData(workspaceId: string, membershipId: string, version: number) {
  return Buffer.from(JSON.stringify(['member-browser-profile-v1', workspaceId, membershipId, version]));
}

function profileCipher(input: MemberBrowserProfileOptions['keyring']) {
  let ring: Keyring | undefined;
  function keys(): Keyring | null {
    if (ring) return ring;
    try {
      const parsed = browserLoginKeyringSchema.parse(typeof input === 'function' ? input() : input);
      const key = parsed.keys[parsed.activeKeyId];
      if (!key) return null;
      ring = {
        keyId: parsed.activeKeyId,
        key: Buffer.from(key, 'hex'),
        previous: new Map(
          Object.entries(parsed.keys)
            .filter(([id]) => id !== parsed.activeKeyId)
            .map(([id, hex]) => [id, Buffer.from(hex, 'hex')]),
        ),
      };
      return ring;
    } catch {
      return null;
    }
  }
  return {
    enabled: () => keys() !== null,
    encrypt(
      workspaceId: string,
      membershipId: string,
      version: number,
      state: BrowserSiteState,
    ): ReturnType<typeof encryptCompact> | null {
      const active = keys();
      if (!active) return null;
      const serialized = JSON.stringify(browserSiteStateSchema.parse(state));
      if (Buffer.byteLength(serialized) > MAX_BROWSER_PROFILE_BYTES) return null;
      return encryptCompact(serialized, active, associatedData(workspaceId, membershipId, version));
    },
    decrypt(workspaceId: string, row: z.infer<typeof rowSchema>): BrowserSiteState | null {
      const active = keys();
      if (!active) return null;
      try {
        const plain = decrypt(
          compactEnvelopeSchema.parse(row.state),
          active,
          associatedData(workspaceId, row.membership_id, row.version),
        );
        return browserSiteStateSchema.parse(JSON.parse(plain));
      } catch {
        return null;
      }
    },
  };
}

async function tableInstalled(tx: {
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };
  schema: string;
}) {
  const { rows } = await tx.client.query(`SELECT to_regclass($1) AS name`, [
    qualified(tx.schema, 'tf_member_browser_profiles'),
  ]);
  return Boolean((rows[0] as { name?: string | null } | undefined)?.name);
}

async function actorOf(tx: AuthorizationTransaction, principal: BrowserLoginsPrincipal): Promise<HumanActor> {
  const actor = typeof principal === 'string' ? await resolveHuman(tx, principal) : principal;
  await currentMember(tx, actor);
  return actor;
}

async function deleteProfile(
  tx: { client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }; schema: string },
  membershipId: string,
) {
  await tx.client.query(`DELETE FROM ${qualified(tx.schema, 'tf_member_browser_profiles')} WHERE membership_id=$1`, [
    membershipId,
  ]);
}

async function readProfileForUpdate(
  tx: { client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }; schema: string },
  workspaceId: string,
  membershipId: string,
  cipher: ReturnType<typeof profileCipher>,
): Promise<{ row: z.infer<typeof rowSchema>; state: BrowserSiteState } | null> {
  const tbl = qualified(tx.schema, 'tf_member_browser_profiles');
  const result = await tx.client.query(
    `SELECT membership_id, state, sites, version, saved_at FROM ${tbl} WHERE membership_id=$1 FOR UPDATE`,
    [membershipId],
  );
  if (!result.rows[0]) return null;
  const row = rowSchema.parse(result.rows[0]);
  const state = cipher.decrypt(workspaceId, row);
  if (!state) {
    await deleteProfile(tx, membershipId);
    return null;
  }
  return { row, state };
}

export function createMemberBrowserProfile(options: MemberBrowserProfileOptions) {
  const { runtime } = options;
  const cipher = profileCipher(options.keyring);
  const clock = options.now ?? (() => new Date());

  return {
    enabled: () => cipher.enabled(),

    async summary(workspaceId: string, principal: BrowserLoginsPrincipal): Promise<MemberBrowserProfileSummary> {
      if (!cipher.enabled()) return emptyProfileSummary();
      return runtime.transaction(workspaceId, commonCompatibility, async tx => {
        const actor = await actorOf(tx, principal);
        if (!(await tableInstalled(tx))) return emptyProfileSummary();
        const result = await tx.client.query(
          `SELECT sites, saved_at FROM ${qualified(tx.schema, 'tf_member_browser_profiles')} WHERE membership_id=$1`,
          [actor.membershipId],
        );
        if (!result.rows[0]) return emptyProfileSummary();
        const row = summaryRowSchema.parse(result.rows[0]);
        return { sites: row.sites, savedAt: row.saved_at };
      });
    },

    async load(workspaceId: string, principal: BrowserLoginsPrincipal): Promise<LoadedMemberBrowserProfile | null> {
      if (!cipher.enabled()) return null;
      return runtime.transaction(workspaceId, commonCompatibility, async tx => {
        const actor = await actorOf(tx, principal);
        if (!(await tableInstalled(tx))) return null;
        const found = await readProfileForUpdate(tx, workspaceId, actor.membershipId, cipher);
        return found ? { state: found.state, version: found.row.version } : null;
      });
    },

    async save(
      workspaceId: string,
      principal: BrowserLoginsPrincipal,
      state: BrowserSiteState,
      options?: { excludeSites?: readonly string[]; expectedVersion?: number },
      at: Date = clock(),
    ): Promise<'saved' | 'skipped' | 'stale'> {
      if (!cipher.enabled()) return 'skipped';
      const parsed = browserSiteStateSchema.parse(state);
      const excludeSites = options?.excludeSites ?? [];
      const filtered = excludeSites.length ? filterProfileState(parsed, excludeSites) : parsed;
      return runtime.transaction(workspaceId, commonCompatibility, async tx => {
        const actor = await actorOf(tx, principal);
        if (!(await tableInstalled(tx))) return 'skipped';
        const tbl = qualified(tx.schema, 'tf_member_browser_profiles');
        const current = await readProfileForUpdate(tx, workspaceId, actor.membershipId, cipher);
        const currentVersion = current?.row.version ?? 0;
        if (options?.expectedVersion !== undefined && currentVersion !== options.expectedVersion) {
          return 'stale';
        }
        const merged =
          excludeSites.length && current ? mergePreservedSites(filtered, current.state, excludeSites) : filtered;
        if (!merged.cookies.length && !merged.origins.length) return 'skipped';
        const sites = profileSitesOf(merged);
        const version = currentVersion + 1;
        const envelope = cipher.encrypt(workspaceId, actor.membershipId, version, merged);
        if (!envelope) return 'skipped';
        await tx.client.query(
          `INSERT INTO ${tbl}(membership_id, state, sites, version, saved_at)
           VALUES($1, $2, $3, $4, $5)
           ON CONFLICT (membership_id) DO UPDATE SET
             state = EXCLUDED.state,
             sites = EXCLUDED.sites,
             version = EXCLUDED.version,
             saved_at = EXCLUDED.saved_at`,
          [actor.membershipId, JSON.stringify(envelope), sites, version, at],
        );
        return 'saved';
      });
    },

    async extractSite(
      workspaceId: string,
      principal: BrowserLoginsPrincipal,
      site: string,
    ): Promise<BrowserSiteState | null> {
      const loaded = await this.load(workspaceId, principal);
      if (!loaded) return null;
      const extracted = extractSiteState(loaded.state, site);
      if (!extracted.cookies.length && !extracted.origins.length) return null;
      return extracted;
    },

    async removeSite(
      workspaceId: string,
      principal: BrowserLoginsPrincipal,
      site: string,
      at: Date = clock(),
    ): Promise<MemberBrowserProfileSummary> {
      if (!cipher.enabled()) return emptyProfileSummary();
      const normalized = browserSiteSchema.parse(site);
      return runtime.transaction(workspaceId, commonCompatibility, async tx => {
        const actor = await actorOf(tx, principal);
        if (!(await tableInstalled(tx))) return emptyProfileSummary();
        const tbl = qualified(tx.schema, 'tf_member_browser_profiles');
        const found = await readProfileForUpdate(tx, workspaceId, actor.membershipId, cipher);
        if (!found) return emptyProfileSummary();
        const remaining = filterProfileState(found.state, [normalized]);
        if (!remaining.cookies.length && !remaining.origins.length) {
          await deleteProfile(tx, actor.membershipId);
          return emptyProfileSummary();
        }
        const version = found.row.version + 1;
        const envelope = cipher.encrypt(workspaceId, actor.membershipId, version, remaining);
        if (!envelope) {
          await deleteProfile(tx, actor.membershipId);
          return emptyProfileSummary();
        }
        const sites = profileSitesOf(remaining);
        await tx.client.query(`UPDATE ${tbl} SET state=$2, sites=$3, version=$4, saved_at=$5 WHERE membership_id=$1`, [
          actor.membershipId,
          JSON.stringify(envelope),
          sites,
          version,
          at,
        ]);
        return { sites, savedAt: at.toISOString() };
      });
    },

    async clear(workspaceId: string, principal: BrowserLoginsPrincipal): Promise<void> {
      await runtime.transaction(workspaceId, commonCompatibility, async tx => {
        const actor = await actorOf(tx, principal);
        if (!(await tableInstalled(tx))) return;
        await deleteProfile(tx, actor.membershipId);
      });
    },
  };
}

export type MemberBrowserProfileStore = ReturnType<typeof createMemberBrowserProfile>;
