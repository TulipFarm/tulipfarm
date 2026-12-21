import {
  fetchVerifiedOfficialSkillsBundle,
  getActiveOfficialSkillsBundle,
  loadVendoredOfficialSkillsBundle,
  officialSkillsConfig,
  setActiveOfficialSkillsBundle,
  verifyOfficialSkillsBundle,
  type OfficialSkillsBundle,
} from './official-skills.ts';

export type OfficialSkillsQueryablePool = {
  query: <Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => Promise<{ rows: Row[] }>;
};

export type StoredOfficialSkillsMeta = {
  bundleSha256: string;
  commitSha: string;
  manifestUrl: string;
  etag: string | null;
  syncedAt: Date;
};

export type StoredOfficialSkillsRow = StoredOfficialSkillsMeta & {
  bundleJson: unknown;
};

type MetaRow = {
  bundle_sha256: string;
  commit_sha: string;
  manifest_url: string;
  etag: string | null;
  synced_at: Date | string;
};

type BundleRow = MetaRow & {
  bundle_json: unknown;
};

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function mapMetaRow(row: MetaRow): StoredOfficialSkillsMeta {
  return {
    bundleSha256: row.bundle_sha256,
    commitSha: row.commit_sha,
    manifestUrl: row.manifest_url,
    etag: row.etag,
    syncedAt: toDate(row.synced_at),
  };
}

export async function readStoredOfficialSkillsMeta(
  pool: OfficialSkillsQueryablePool,
): Promise<StoredOfficialSkillsMeta | null> {
  const { rows } = await pool.query<MetaRow>(
    `SELECT bundle_sha256, commit_sha, manifest_url, etag, synced_at
     FROM app.official_skills_bundles
     WHERE slot = 'active'`,
  );
  const row = rows[0];
  return row ? mapMetaRow(row) : null;
}

export async function readStoredOfficialSkillsBundle(
  pool: OfficialSkillsQueryablePool,
): Promise<StoredOfficialSkillsRow | null> {
  const { rows } = await pool.query<BundleRow>(
    `SELECT bundle_sha256, commit_sha, manifest_url, etag, synced_at, bundle_json
     FROM app.official_skills_bundles
     WHERE slot = 'active'`,
  );
  const row = rows[0];
  return row ? { ...mapMetaRow(row), bundleJson: row.bundle_json } : null;
}

export async function writeStoredOfficialSkillsBundle(
  pool: OfficialSkillsQueryablePool,
  input: {
    bundleSha256: string;
    commitSha: string;
    manifestUrl: string;
    etag: string | null;
    bundle: OfficialSkillsBundle;
  },
): Promise<void> {
  await pool.query(
    `INSERT INTO app.official_skills_bundles (
       slot,
       bundle_sha256,
       commit_sha,
       manifest_url,
       etag,
       synced_at,
       bundle_json
     )
     VALUES ('active', $1, $2, $3, $4, now(), $5::jsonb)
     ON CONFLICT (slot) DO UPDATE SET
       bundle_sha256 = EXCLUDED.bundle_sha256,
       commit_sha = EXCLUDED.commit_sha,
       manifest_url = EXCLUDED.manifest_url,
       etag = EXCLUDED.etag,
       synced_at = now(),
       bundle_json = EXCLUDED.bundle_json`,
    [input.bundleSha256, input.commitSha, input.manifestUrl, input.etag, JSON.stringify(input.bundle)],
  );
}

export type RefreshOfficialSkillsResult =
  | { status: 'disabled'; bundleSha256: string }
  | { status: 'empty'; bundleSha256: string }
  | { status: 'unchanged'; bundleSha256: string }
  | { status: 'reloaded'; bundleSha256: string; skillCount: number };

function activateVendoredSnapshot() {
  const vendored = loadVendoredOfficialSkillsBundle();
  setActiveOfficialSkillsBundle(vendored);
  return vendored;
}

export async function refreshOfficialSkillsFromStore({
  pool,
  env = process.env,
}: {
  pool: OfficialSkillsQueryablePool;
  env?: NodeJS.ProcessEnv;
}): Promise<RefreshOfficialSkillsResult> {
  if (!officialSkillsConfig(env).syncEnabled) {
    const vendored = activateVendoredSnapshot();
    return { status: 'disabled', bundleSha256: vendored.bundleSha256 };
  }
  const { rows } = await pool.query<{ bundle_sha256: string }>(
    `SELECT bundle_sha256 FROM app.official_skills_bundles WHERE slot = 'active'`,
  );
  const meta = rows[0];
  const active = getActiveOfficialSkillsBundle();
  if (!meta) {
    return { status: 'empty', bundleSha256: active.bundleSha256 };
  }
  if (meta.bundle_sha256 === active.bundleSha256) {
    return { status: 'unchanged', bundleSha256: active.bundleSha256 };
  }
  const full = await readStoredOfficialSkillsBundle(pool);
  if (!full) {
    return { status: 'empty', bundleSha256: active.bundleSha256 };
  }
  const verified = verifyOfficialSkillsBundle(full.bundleJson);
  setActiveOfficialSkillsBundle({
    ...verified,
    bundleSha256: full.bundleSha256,
  });
  return { status: 'reloaded', bundleSha256: full.bundleSha256, skillCount: verified.skills.length };
}

export type SyncOfficialSkillsResult =
  | { status: 'disabled'; bundleSha256: string }
  | { status: 'not-modified'; bundleSha256: string }
  | { status: 'updated'; bundleSha256: string; commitSha: string; skillCount: number };

export async function syncOfficialSkillsToStore({
  pool,
  env = process.env,
  fetchImpl,
  signal,
  allowInsecureLocalhost,
}: {
  pool: OfficialSkillsQueryablePool;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
  allowInsecureLocalhost?: boolean;
}): Promise<SyncOfficialSkillsResult> {
  const config = officialSkillsConfig(env);
  if (!config.syncEnabled) {
    const vendored = activateVendoredSnapshot();
    return { status: 'disabled', bundleSha256: vendored.bundleSha256 };
  }

  const current = await readStoredOfficialSkillsMeta(pool);
  const fetched = await fetchVerifiedOfficialSkillsBundle({
    manifestUrl: config.manifestUrl,
    ...(current?.etag ? { etag: current.etag } : {}),
    ...(current?.bundleSha256 ? { currentBundleSha256: current.bundleSha256 } : {}),
    ...(fetchImpl ? { fetchImpl } : {}),
    ...(signal ? { signal } : {}),
    ...(allowInsecureLocalhost !== undefined ? { allowInsecureLocalhost } : {}),
  });

  if (fetched.status === 'not-modified' || fetched.status === 'unchanged') {
    await refreshOfficialSkillsFromStore({ pool, env });
    return {
      status: 'not-modified',
      bundleSha256: current?.bundleSha256 ?? getActiveOfficialSkillsBundle().bundleSha256,
    };
  }

  await writeStoredOfficialSkillsBundle(pool, {
    bundleSha256: fetched.bundle.bundleSha256,
    commitSha: fetched.bundle.commitSha,
    manifestUrl: config.manifestUrl,
    etag: fetched.etag,
    bundle: fetched.bundle.raw,
  });
  setActiveOfficialSkillsBundle(fetched.bundle);
  return {
    status: 'updated',
    bundleSha256: fetched.bundle.bundleSha256,
    commitSha: fetched.bundle.commitSha,
    skillCount: fetched.bundle.skills.length,
  };
}

export const defaultOfficialSkillsCachePollIntervalMs = 45_000;

export function startOfficialSkillsCachePoller({
  pool,
  env = process.env,
  intervalMs = defaultOfficialSkillsCachePollIntervalMs,
  onError,
}: {
  pool: OfficialSkillsQueryablePool;
  env?: NodeJS.ProcessEnv;
  intervalMs?: number;
  onError?: (error: unknown) => void;
}) {
  let stopping = false;
  let pending: Promise<void> | undefined;

  const tick = () => {
    if (stopping || pending) return;
    pending = refreshOfficialSkillsFromStore({ pool, env })
      .then(
        () => undefined,
        error => {
          onError?.(error);
        },
      )
      .finally(() => {
        pending = undefined;
      });
  };

  tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref();

  return {
    refresh: () => refreshOfficialSkillsFromStore({ pool, env }),
    stop: async () => {
      stopping = true;
      clearInterval(timer);
      await pending;
    },
  };
}
