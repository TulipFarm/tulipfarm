import { createHash, randomUUID } from 'node:crypto';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import {
  prepareExecutionAllocation,
  resolveExecutionProfileForMemory,
  runExecutionJob,
  type ExecutionAllocation,
  type ExecutionBackend,
  type RunnableExecutionConfiguration,
} from '@tulipfarm/execution-contract';
import { commonCompatibility, qualified, workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';
import { codingGitSecret } from './coding-runs.ts';

export const WARM_SNAPSHOT_COMMON_VERSION = 173;
export const WARM_SNAPSHOT_TTL_DAYS = 14;
export const WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE = 'coding';
export const WARM_SNAPSHOT_SETUP_FILE = '.tulipfarm/setup.yml';
export const WARM_SNAPSHOT_BUILD_TIMEOUT_MS = 15 * 60_000;

export const WARM_SNAPSHOT_LOCKFILES = [
  'pnpm-lock.yaml',
  'package-lock.json',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'Cargo.lock',
  'uv.lock',
  'poetry.lock',
  'requirements.txt',
  'go.sum',
  'Gemfile.lock',
] as const;

const LOCKFILE_INSTALL_COMMANDS: readonly (readonly [string, string])[] = [
  ['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'],
  ['package-lock.json', 'npm ci'],
  ['yarn.lock', 'yarn install --frozen-lockfile'],
  ['bun.lock', 'bun install --frozen-lockfile'],
  ['bun.lockb', 'bun install --frozen-lockfile'],
  ['Cargo.lock', 'cargo fetch'],
  ['uv.lock', 'uv sync --frozen'],
  ['poetry.lock', 'poetry install --no-interaction'],
  ['requirements.txt', 'pip install -r requirements.txt'],
  ['go.sum', 'go mod download'],
  ['Gemfile.lock', 'bundle install'],
];

const REPO_PATTERN = /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
const WARM_SNAPSHOT_COMPATIBILITY = Object.freeze({
  minimum: WARM_SNAPSHOT_COMMON_VERSION,
  maximum: commonCompatibility.maximum,
});

export type WarmSnapshotStatus = 'building' | 'ready' | 'failed';

export type CodingWarmSnapshotRecord = {
  repository: string;
  branch: string;
  baseTemplate: string;
  snapshotName: string;
  revision: number;
  lockfileHash: string;
  setupHash: string;
  commitSha: string;
  status: WarmSnapshotStatus;
  lastError: string | null;
  builtAt: string | null;
  lastUsedAt: string;
  updatedAt: string;
};

export type CodingRepoSettingsRecord = {
  repository: string;
  setupCommand: string | null;
  updatedAt: string;
};

export type SetupCommandResolution = {
  command: string | null;
  source: 'settings' | 'repo-file' | 'auto' | 'none';
};

export function normalizeWarmSnapshotRepository(repository: string): string {
  const normalized = repository.trim().toLowerCase();
  if (!REPO_PATTERN.test(normalized)) throw new Error(`Invalid repository name: ${repository}`);
  return normalized;
}

export function warmSnapshotBaseHash(
  workspaceId: string,
  repository: string,
  branch: string,
  baseTemplate = WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE,
): string {
  return createHash('sha256')
    .update(`${workspaceId}\0${normalizeWarmSnapshotRepository(repository)}\0${branch}\0${baseTemplate}`)
    .digest('hex')
    .slice(0, 12);
}

export function warmSnapshotName(
  workspaceId: string,
  repository: string,
  branch: string,
  revision: number,
  baseTemplate = WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE,
): string {
  const safeRevision = Math.max(1, Math.trunc(revision));
  return `tf-warm-${warmSnapshotBaseHash(workspaceId, repository, branch, baseTemplate)}-${safeRevision}`;
}

export function parseSetupYaml(content: string): string | null {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? '';
    const match = /^\s*setup\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const rawValue = (match[1] ?? '').trim();
    if (rawValue === '|' || rawValue === '|-' || rawValue === '>' || rawValue === '>-') {
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      for (let next = index + 1; next < lines.length; next++) {
        const candidate = lines[next] ?? '';
        if (candidate.trim().length === 0) {
          blockLines.push('');
          continue;
        }
        const indentMatch = /^(\s+)/.exec(candidate);
        if (!indentMatch) break;
        const indent = indentMatch[1]?.length ?? 0;
        if (baseIndent === null) baseIndent = indent;
        if (indent < baseIndent) break;
        blockLines.push(candidate.slice(baseIndent));
      }
      const joined = (rawValue.startsWith('>') ? blockLines.join(' ') : blockLines.join('\n')).trim();
      return joined.length > 0 ? joined : null;
    }
    if (!rawValue) return null;
    const unquoted =
      (rawValue.startsWith('"') && rawValue.endsWith('"')) || (rawValue.startsWith("'") && rawValue.endsWith("'"))
        ? rawValue.slice(1, -1).trim()
        : rawValue;
    return unquoted.length > 0 ? unquoted : null;
  }
  return null;
}

export function resolveSetupCommand(input: {
  settingsSetupCommand?: string | null;
  repoSetupYaml?: string | null;
  presentLockfiles?: readonly string[];
}): SetupCommandResolution {
  const settingsCommand = input.settingsSetupCommand?.trim();
  if (settingsCommand) return { command: settingsCommand, source: 'settings' };
  const repoCommand = input.repoSetupYaml ? parseSetupYaml(input.repoSetupYaml) : null;
  if (repoCommand) return { command: repoCommand, source: 'repo-file' };
  const present = new Set(input.presentLockfiles ?? []);
  const commands: string[] = [];
  for (const [lockfile, command] of LOCKFILE_INSTALL_COMMANDS) {
    if (present.has(lockfile) && !commands.includes(command)) commands.push(command);
  }
  if (commands.length > 0) return { command: commands.join(' && '), source: 'auto' };
  return { command: null, source: 'none' };
}

export function shouldRefreshWarmSnapshotForPush(changedPaths: readonly string[]): boolean {
  for (const rawPath of changedPaths) {
    const normalized = rawPath.replace(/^\/+/, '');
    if (normalized === WARM_SNAPSHOT_SETUP_FILE) return true;
    const base = normalized.split('/').pop() ?? '';
    if ((WARM_SNAPSHOT_LOCKFILES as readonly string[]).includes(base)) return true;
  }
  return false;
}

export function extractGitHubPushChanges(payload: unknown): {
  repository: string;
  branch: string;
  changedPaths: string[];
} | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as {
    ref?: unknown;
    deleted?: unknown;
    repository?: { full_name?: unknown };
    commits?: unknown;
  };
  if (record.deleted === true) return null;
  if (typeof record.ref !== 'string' || !record.ref.startsWith('refs/heads/')) return null;
  const branch = record.ref.slice('refs/heads/'.length).trim();
  const fullName = record.repository?.full_name;
  if (!branch || typeof fullName !== 'string') return null;
  let repository: string;
  try {
    repository = normalizeWarmSnapshotRepository(fullName);
  } catch {
    return null;
  }
  const changedPaths = new Set<string>();
  if (Array.isArray(record.commits)) {
    for (const commit of record.commits) {
      if (!commit || typeof commit !== 'object') continue;
      const entry = commit as { added?: unknown; modified?: unknown; removed?: unknown };
      for (const list of [entry.added, entry.modified, entry.removed]) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item === 'string' && item.trim()) changedPaths.add(item);
        }
      }
    }
  }
  return { repository, branch, changedPaths: [...changedPaths] };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function buildWarmSnapshotScript(input: {
  repository: string;
  branch: string;
  settingsSetupCommand?: string | null;
}): string {
  const repository = normalizeWarmSnapshotRepository(input.repository);
  const setupOverride = input.settingsSetupCommand?.trim() ?? '';
  const autoDetect = LOCKFILE_INSTALL_COMMANDS.map(
    ([file, cmd]) => `if [ -f ${shellQuote(file)} ]; then TF_AUTO_CMDS="$TF_AUTO_CMDS${cmd}\n"; fi`,
  ).join('\n  ');
  const lockfileHashFiles = [...WARM_SNAPSHOT_LOCKFILES, WARM_SNAPSHOT_SETUP_FILE].map(shellQuote).join(' ');
  return [
    'set -eu',
    'export CI=true',
    'WORK="/workspace"',
    'REPO="$WORK/repo"',
    'mkdir -p "$WORK"',
    'rm -rf "$REPO"',
    'export GIT_TERMINAL_PROMPT=0',
    `git clone --depth 1 --branch ${shellQuote(input.branch)} --single-branch ${shellQuote(`https://github.com/${repository}.git`)} "$REPO"`,
    'cd "$REPO"',
    'HEAD_SHA=$(git rev-parse HEAD)',
    `LOCKFILE_HASH=$({ for f in ${lockfileHashFiles}; do if [ -f "$f" ]; then printf '%s\\n' "$f"; cat "$f"; fi; done; } | sha256sum | awk '{print $1}')`,
    `SETTINGS_CMD=${shellQuote(setupOverride)}`,
    'SETUP_CMD=""',
    'if [ -n "$SETTINGS_CMD" ]; then',
    '  SETUP_CMD="$SETTINGS_CMD"',
    `elif [ -f ${shellQuote(WARM_SNAPSHOT_SETUP_FILE)} ]; then`,
    `  SETUP_CMD=$(node -e 'const fs=require("node:fs");const lines=fs.readFileSync(process.argv[1],"utf8").replace(/\\r\\n/g,"\\n").split("\\n");for(let i=0;i<lines.length;i++){const m=/^\\s*setup\\s*:\\s*(.*)$/.exec(lines[i]);if(!m)continue;const v=m[1].trim();if(v==="|"||v==="|-"||v===">"||v===">-"){const out=[];let base=null;for(let j=i+1;j<lines.length;j++){if(!lines[j].trim()){out.push("");continue;}const im=/^(\\s+)/.exec(lines[j]);if(!im)break;const ind=im[1].length;if(base===null)base=ind;if(ind<base)break;out.push(lines[j].slice(base));}process.stdout.write((v.startsWith(">")?out.join(" "):out.join("\\n")).trim());break;}const q=String.fromCharCode(39);const stripped=(v.startsWith('"')&&v.endsWith('"'))||(v.startsWith(q)&&v.endsWith(q))?v.slice(1,-1):v;process.stdout.write(stripped.trim());break;}' ${shellQuote(WARM_SNAPSHOT_SETUP_FILE)} || true)`,
    'fi',
    'if [ -z "$SETUP_CMD" ]; then',
    '  TF_AUTO_CMDS=""',
    `  ${autoDetect}`,
    '  SETUP_CMD=$(printf "%b" "$TF_AUTO_CMDS" | awk \'!seen[$0]++ && NF\' | paste -sd "&" - | sed \'s/&/ \\&\\& /g\')',
    'fi',
    'SETUP_HASH=$(printf "%s" "$SETUP_CMD" | sha256sum | awk \'{print $1}\')',
    'if [ -n "$SETUP_CMD" ]; then',
    '  sh -c "$SETUP_CMD"',
    'fi',
    'printf \'TF_WARM_SNAPSHOT_META={"commitSha":"%s","lockfileHash":"%s","setupHash":"%s"}\\n\' "$HEAD_SHA" "$LOCKFILE_HASH" "$SETUP_HASH"',
  ].join('\n');
}

export function parseWarmSnapshotMeta(output: string): {
  commitSha: string;
  lockfileHash: string;
  setupHash: string;
} {
  const lines = output.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index] ?? '';
    const prefix = 'TF_WARM_SNAPSHOT_META=';
    const position = line.indexOf(prefix);
    if (position === -1) continue;
    try {
      const parsed = JSON.parse(line.slice(position + prefix.length)) as Partial<{
        commitSha: string;
        lockfileHash: string;
        setupHash: string;
      }>;
      return {
        commitSha: typeof parsed.commitSha === 'string' ? parsed.commitSha : '',
        lockfileHash: typeof parsed.lockfileHash === 'string' ? parsed.lockfileHash : '',
        setupHash: typeof parsed.setupHash === 'string' ? parsed.setupHash : '',
      };
    } catch {
      return { commitSha: '', lockfileHash: '', setupHash: '' };
    }
  }
  return { commitSha: '', lockfileHash: '', setupHash: '' };
}

type SnapshotRow = {
  repository: string;
  branch: string;
  base_template: string;
  snapshot_name: string;
  revision: number;
  lockfile_hash: string;
  setup_hash: string;
  commit_sha: string;
  status: WarmSnapshotStatus;
  last_error: string | null;
  built_at: Date | string | null;
  last_used_at: Date | string;
  updated_at: Date | string;
};

function mapSnapshotRow(row: SnapshotRow): CodingWarmSnapshotRecord {
  return {
    repository: row.repository,
    branch: row.branch,
    baseTemplate: row.base_template,
    snapshotName: row.snapshot_name,
    revision: row.revision,
    lockfileHash: row.lockfile_hash,
    setupHash: row.setup_hash,
    commitSha: row.commit_sha,
    status: row.status,
    lastError: row.last_error,
    builtAt: row.built_at ? new Date(row.built_at).toISOString() : null,
    lastUsedAt: new Date(row.last_used_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

type RuntimeLike = Pick<ConversationRuntime, 'transaction'>;

export async function findReadyWarmSnapshot(
  runtime: RuntimeLike,
  workspaceId: string,
  repository: string,
  branch: string,
  baseTemplate = WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE,
): Promise<CodingWarmSnapshotRecord | null> {
  const normalized = normalizeWarmSnapshotRepository(repository);
  try {
    return await runtime.transaction(workspaceId, WARM_SNAPSHOT_COMPATIBILITY, async tx => {
      const result = await tx.client.query<SnapshotRow>(
        `UPDATE ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
         SET last_used_at = clock_timestamp()
         WHERE repository = $1 AND branch = $2 AND base_template = $3 AND status = 'ready'
         RETURNING repository, branch, base_template, snapshot_name, revision, lockfile_hash, setup_hash, commit_sha, status, last_error, built_at, last_used_at, updated_at`,
        [normalized, branch, baseTemplate],
      );
      return result.rows[0] ? mapSnapshotRow(result.rows[0]) : null;
    });
  } catch (error) {
    if (workspaceSchemaPending(error)) return null;
    throw error;
  }
}

export async function findUsableWarmSnapshot(input: {
  backend: ExecutionBackend;
  runtime: RuntimeLike;
  workspaceId: string;
  repository: string;
  branch: string;
  signal: AbortSignal;
}): Promise<CodingWarmSnapshotRecord | null> {
  const { backend, runtime, workspaceId, repository, branch, signal } = input;
  if (!backend.descriptor.capabilities.snapshots) return null;
  const snapshot = await findReadyWarmSnapshot(runtime, workspaceId, repository, branch).catch(() => null);
  if (!snapshot || !backend.hasSnapshot) return snapshot;
  const exists = await backend.hasSnapshot({ name: snapshot.snapshotName, workspaceId }, { signal }).catch(() => true);
  return exists ? snapshot : null;
}

export async function loadCodingRepoSetupCommand(
  runtime: RuntimeLike,
  workspaceId: string,
  repository: string,
): Promise<string | null> {
  const normalized = normalizeWarmSnapshotRepository(repository);
  try {
    return await runtime.transaction(workspaceId, WARM_SNAPSHOT_COMPATIBILITY, async tx => {
      const result = await tx.client.query<{ setup_command: string | null }>(
        `SELECT setup_command FROM ${qualified(tx.schema, 'tf_coding_repo_settings')} WHERE repository = $1`,
        [normalized],
      );
      return result.rows[0]?.setup_command ?? null;
    });
  } catch (error) {
    if (workspaceSchemaPending(error)) return null;
    throw error;
  }
}

export async function beginWarmSnapshotBuild(
  runtime: RuntimeLike,
  workspaceId: string,
  input: { repository: string; branch: string; baseTemplate?: string },
): Promise<{ snapshotName: string; revision: number; previousSnapshotName: string | null } | null> {
  const repository = normalizeWarmSnapshotRepository(input.repository);
  const baseTemplate = input.baseTemplate ?? WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE;
  return runtime.transaction(workspaceId, WARM_SNAPSHOT_COMPATIBILITY, async tx => {
    const existing = await tx.client.query<{
      revision: number;
      snapshot_name: string;
      status: WarmSnapshotStatus;
      stale: boolean;
    }>(
      `SELECT revision, snapshot_name, status, (updated_at < clock_timestamp() - interval '20 minutes') AS stale
       FROM ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
       WHERE repository = $1 AND branch = $2 AND base_template = $3
       FOR UPDATE`,
      [repository, input.branch, baseTemplate],
    );
    const current = existing.rows[0];
    if (current && current.status === 'building' && !current.stale) return null;
    const nextRevision = current ? current.revision + 1 : 1;
    const nextName = warmSnapshotName(workspaceId, repository, input.branch, nextRevision, baseTemplate);
    if (current) {
      await tx.client.query(
        `UPDATE ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
         SET snapshot_name = $4, revision = $5, status = 'building', last_error = NULL, updated_at = clock_timestamp()
         WHERE repository = $1 AND branch = $2 AND base_template = $3`,
        [repository, input.branch, baseTemplate, nextName, nextRevision],
      );
    } else {
      await tx.client.query(
        `INSERT INTO ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
         (repository, branch, base_template, snapshot_name, revision, status)
         VALUES ($1, $2, $3, $4, $5, 'building')`,
        [repository, input.branch, baseTemplate, nextName, nextRevision],
      );
    }
    return {
      snapshotName: nextName,
      revision: nextRevision,
      previousSnapshotName: current?.status === 'ready' ? current.snapshot_name : null,
    };
  });
}

export async function completeWarmSnapshotBuild(
  runtime: RuntimeLike,
  workspaceId: string,
  input: {
    repository: string;
    branch: string;
    baseTemplate?: string;
    revision: number;
    commitSha: string;
    lockfileHash: string;
    setupHash: string;
  },
): Promise<void> {
  const repository = normalizeWarmSnapshotRepository(input.repository);
  const baseTemplate = input.baseTemplate ?? WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE;
  await runtime.transaction(workspaceId, WARM_SNAPSHOT_COMPATIBILITY, async tx => {
    await tx.client.query(
      `UPDATE ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
       SET status = 'ready', commit_sha = $5, lockfile_hash = $6, setup_hash = $7, last_error = NULL, built_at = clock_timestamp(), last_used_at = clock_timestamp(), updated_at = clock_timestamp()
       WHERE repository = $1 AND branch = $2 AND base_template = $3 AND revision = $4`,
      [repository, input.branch, baseTemplate, input.revision, input.commitSha, input.lockfileHash, input.setupHash],
    );
  });
}

export async function failWarmSnapshotBuild(
  runtime: RuntimeLike,
  workspaceId: string,
  input: {
    repository: string;
    branch: string;
    baseTemplate?: string;
    revision: number;
    error: string;
  },
): Promise<void> {
  const repository = normalizeWarmSnapshotRepository(input.repository);
  const baseTemplate = input.baseTemplate ?? WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE;
  await runtime.transaction(workspaceId, WARM_SNAPSHOT_COMPATIBILITY, async tx => {
    await tx.client.query(
      `UPDATE ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
       SET status = 'failed', last_error = $5, updated_at = clock_timestamp()
       WHERE repository = $1 AND branch = $2 AND base_template = $3 AND revision = $4`,
      [repository, input.branch, baseTemplate, input.revision, input.error.slice(0, 1000)],
    );
  });
}

export async function listWorkspaceWarmSnapshots(
  runtime: RuntimeLike,
  workspaceId: string,
): Promise<{ snapshots: CodingWarmSnapshotRecord[]; repoSettings: CodingRepoSettingsRecord[] }> {
  try {
    return await runtime.transaction(workspaceId, WARM_SNAPSHOT_COMPATIBILITY, async tx => {
      const [snapshots, settings] = await Promise.all([
        tx.client.query<SnapshotRow>(
          `SELECT repository, branch, base_template, snapshot_name, revision, lockfile_hash, setup_hash, commit_sha, status, last_error, built_at, last_used_at, updated_at
           FROM ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
           ORDER BY updated_at DESC`,
        ),
        tx.client.query<{ repository: string; setup_command: string | null; updated_at: Date | string }>(
          `SELECT repository, setup_command, updated_at
           FROM ${qualified(tx.schema, 'tf_coding_repo_settings')}
           ORDER BY repository ASC`,
        ),
      ]);
      return {
        snapshots: snapshots.rows.map(mapSnapshotRow),
        repoSettings: settings.rows.map(row => ({
          repository: row.repository,
          setupCommand: row.setup_command,
          updatedAt: new Date(row.updated_at).toISOString(),
        })),
      };
    });
  } catch (error) {
    if (workspaceSchemaPending(error)) return { snapshots: [], repoSettings: [] };
    throw error;
  }
}

export async function deleteWarmSnapshotRecord(
  runtime: RuntimeLike,
  workspaceId: string,
  input: { repository: string; branch: string; baseTemplate?: string },
): Promise<string | null> {
  const repository = normalizeWarmSnapshotRepository(input.repository);
  const baseTemplate = input.baseTemplate ?? WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE;
  return runtime.transaction(workspaceId, WARM_SNAPSHOT_COMPATIBILITY, async tx => {
    const result = await tx.client.query<{ snapshot_name: string }>(
      `DELETE FROM ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
       WHERE repository = $1 AND branch = $2 AND base_template = $3
       RETURNING snapshot_name`,
      [repository, input.branch, baseTemplate],
    );
    return result.rows[0]?.snapshot_name ?? null;
  });
}

export async function findWarmSnapshotsForRepositoryBranch(
  runtime: RuntimeLike,
  workspaceId: string,
  repository: string,
  branch: string,
): Promise<CodingWarmSnapshotRecord[]> {
  const normalized = normalizeWarmSnapshotRepository(repository);
  try {
    return await runtime.transaction(workspaceId, WARM_SNAPSHOT_COMPATIBILITY, async tx => {
      const result = await tx.client.query<SnapshotRow>(
        `SELECT repository, branch, base_template, snapshot_name, revision, lockfile_hash, setup_hash, commit_sha, status, last_error, built_at, last_used_at, updated_at
         FROM ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
         WHERE repository = $1 AND branch = $2`,
        [normalized, branch],
      );
      return result.rows.map(mapSnapshotRow);
    });
  } catch (error) {
    if (workspaceSchemaPending(error)) return [];
    throw error;
  }
}

export async function buildWarmSnapshot(input: {
  backend: ExecutionBackend;
  configuration: RunnableExecutionConfiguration;
  runtime: RuntimeLike;
  workspaceId: string;
  repository: string;
  branch: string;
  githubToken: string;
  memoryMiB?: number;
  cpuMillis?: number;
  baseTemplate?: string;
  signal?: AbortSignal;
}): Promise<
  | { status: 'unsupported' }
  | { status: 'already-building' }
  | { status: 'ready'; snapshotName: string; revision: number }
  | { status: 'failed'; error: string }
> {
  if (!input.backend.descriptor.capabilities.snapshots || !input.backend.snapshot) return { status: 'unsupported' };
  const baseTemplate = input.baseTemplate ?? WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE;
  const started = await beginWarmSnapshotBuild(input.runtime, input.workspaceId, {
    repository: input.repository,
    branch: input.branch,
    baseTemplate,
  });
  if (!started) return { status: 'already-building' };
  const settingsSetupCommand = await loadCodingRepoSetupCommand(input.runtime, input.workspaceId, input.repository);
  const signal = input.signal ?? AbortSignal.timeout(WARM_SNAPSHOT_BUILD_TIMEOUT_MS + 60_000);
  const allocation: ExecutionAllocation = {
    areaId: randomUUID(),
    allocationId: randomUUID(),
    generation: 1,
  };
  const profile = resolveExecutionProfileForMemory(input.configuration, {
    memoryMiB: input.memoryMiB,
    cpuMillis: input.cpuMillis,
  });
  const deadline = new Date(Date.now() + WARM_SNAPSHOT_BUILD_TIMEOUT_MS + 60_000).toISOString();
  try {
    const state = await prepareExecutionAllocation(
      input.backend,
      input.configuration,
      allocation,
      {
        workspaceId: input.workspaceId,
        profile,
        deadline,
        secrets: [codingGitSecret(input.githubToken)],
      },
      signal,
    );
    if (state !== 'ready') {
      const error = `Warm snapshot builder sandbox did not become ready (state: ${state})`;
      await failWarmSnapshotBuild(input.runtime, input.workspaceId, {
        repository: input.repository,
        branch: input.branch,
        baseTemplate,
        revision: started.revision,
        error,
      });
      return { status: 'failed', error };
    }
    const script = buildWarmSnapshotScript({
      repository: input.repository,
      branch: input.branch,
      settingsSetupCommand,
    });
    const run = await runExecutionJob(
      input.backend,
      { ...allocation, jobId: randomUUID() },
      { program: 'sh', args: ['-c', script] },
      WARM_SNAPSHOT_BUILD_TIMEOUT_MS,
      256 * 1024,
      signal,
    );
    if (run.state !== 'completed' || run.exitCode !== 0) {
      const error = (
        run.stderr ||
        run.stdout ||
        `Warm snapshot setup ended with ${run.state} (${run.exitCode ?? 'n/a'})`
      ).trim();
      await failWarmSnapshotBuild(input.runtime, input.workspaceId, {
        repository: input.repository,
        branch: input.branch,
        baseTemplate,
        revision: started.revision,
        error,
      });
      return { status: 'failed', error };
    }
    const meta = parseWarmSnapshotMeta(run.stdout);
    await input.backend.snapshot({ ...allocation, name: started.snapshotName }, { signal });
    await completeWarmSnapshotBuild(input.runtime, input.workspaceId, {
      repository: input.repository,
      branch: input.branch,
      baseTemplate,
      revision: started.revision,
      commitSha: meta.commitSha,
      lockfileHash: meta.lockfileHash,
      setupHash: meta.setupHash,
    });
    if (started.previousSnapshotName && input.backend.deleteSnapshot) {
      await input.backend
        .deleteSnapshot({ name: started.previousSnapshotName, workspaceId: input.workspaceId }, { signal })
        .catch(() => {});
    }
    return { status: 'ready', snapshotName: started.snapshotName, revision: started.revision };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await failWarmSnapshotBuild(input.runtime, input.workspaceId, {
      repository: input.repository,
      branch: input.branch,
      baseTemplate,
      revision: started.revision,
      error: message,
    }).catch(() => {});
    throw error;
  } finally {
    await input.backend.destroy(allocation, { signal: AbortSignal.timeout(30_000) }).catch(() => {});
  }
}

export async function sweepExpiredWarmSnapshots(input: {
  runtime: RuntimeLike;
  workspaceId: string;
  backend?: ExecutionBackend;
  ttlDays?: number;
  signal?: AbortSignal;
}): Promise<number> {
  const ttlDays = input.ttlDays ?? WARM_SNAPSHOT_TTL_DAYS;
  const signal = input.signal ?? AbortSignal.timeout(60_000);
  let expired: SnapshotRow[];
  try {
    expired = await input.runtime.transaction(input.workspaceId, WARM_SNAPSHOT_COMPATIBILITY, async tx => {
      const result = await tx.client.query<SnapshotRow>(
        `SELECT repository, branch, base_template, snapshot_name, revision, lockfile_hash, setup_hash, commit_sha, status, last_error, built_at, last_used_at, updated_at
         FROM ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
         WHERE status <> 'building' AND last_used_at < clock_timestamp() - make_interval(days => $1)`,
        [ttlDays],
      );
      return result.rows;
    });
  } catch (error) {
    if (workspaceSchemaPending(error)) return 0;
    throw error;
  }
  let removed = 0;
  for (const row of expired) {
    if (input.backend?.deleteSnapshot) {
      await input.backend
        .deleteSnapshot({ name: row.snapshot_name, workspaceId: input.workspaceId }, { signal })
        .catch(() => {});
    }
    const deleted = await deleteWarmSnapshotRecord(input.runtime, input.workspaceId, {
      repository: row.repository,
      branch: row.branch,
      baseTemplate: row.base_template,
    });
    if (deleted) removed += 1;
  }
  return removed;
}
