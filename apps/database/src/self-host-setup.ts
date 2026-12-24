import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { loadSecretFiles, SecretFileError } from '@tulipfarm/config/secret-files';
import { z } from 'zod';
import { installExtensions } from './extensions.ts';
import { loadDatabaseExtensions, migrate } from './migrations.ts';
import { bootstrap, connect, ensureKeepDatabase, historyReaderRole } from './postgres.ts';
import { createEmailLogin, inspectEmailLogin } from './product-release-access.ts';
import { productEmailRole, ProductReleaseError } from './product-release.ts';
import { DatabaseError } from './config.ts';
import { StorageReleaseError } from './storage-release.ts';
import {
  configureReleaseLogins,
  databaseUrl,
  ensureBuckets,
  generateKeys,
  randomHex,
  releaseLoginPasswords,
  retryCatalogContention,
  serviceEnvironments,
  writeEnvFile,
  type DatabaseEndpoint,
  type ObjectStorage,
} from './setup.ts';

const help = `Usage: pnpm self-host:setup --out DIR [--api-out API_DIR] [--history-out HISTORY_DIR]

Prepares an empty PostgreSQL server and S3-compatible bucket for a self-hosted
TulipFarm, then writes generated service environment files to DIR:

  api.env  worker.env  storage-worker.env  temporal.env  keep.env  state.json

History reader files go in HISTORY_DIR (default DIR/history). Back up that directory too.
Safe to rerun. state.json holds the other generated keys and passwords; later runs reuse
it so encrypted data stays readable. Keep DIR private and back it up, or import the
files into your secret store and delete them. Output never prints secret values.

Environment:
  HISTORY_READER_PASSWORD              Optional externally managed password for tulipfarm_history_reader.
  TULIPFARM_DATABASE_ADMIN_URL          Superuser URL, for example postgresql://postgres:PASSWORD@postgres:5432/postgres
                                        Query parameters such as ?sslmode=require are copied to generated URLs.
  TULIPFARM_DATABASE_HOST               Optional host:port that services use. Defaults to the admin URL host.
  TULIPFARM_OBJECT_STORAGE_ENDPOINT     S3-compatible endpoint, for example http://object-storage:9000.
                                        Unset uses AWS S3 in TULIPFARM_OBJECT_STORAGE_REGION.
  TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID
  TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY
                                        Optional as a pair. Unset uses the default AWS credential chain.
  TULIPFARM_OBJECT_STORAGE_SOUL_BUCKET  Optional. Defaults to TULIPFARM_OBJECT_STORAGE_BUCKET, then tulipfarm-soul.
  TULIPFARM_OBJECT_STORAGE_FILES_BUCKET Optional. Defaults to tulipfarm-files.
  TULIPFARM_OBJECT_STORAGE_REGION       Required without an endpoint. Defaults to auto with one.
`;

const hex = z.string().regex(/^[a-f0-9]{64}$/);
const stateSchema = z
  .object({
    version: z.literal(1),
    keys: z.object({ runtime: hex, migration: hex, confirmation: hex, email: hex, integration: hex }),
    roles: z.object({ owner: hex, application: hex, temporal: hex, email: hex }),
    releaseLogins: z.record(z.string(), hex),
    betterAuthSecret: hex,
    keep: z.object({ password: hex, token: hex }).strict().optional(),
  })
  .strict();
type State = z.infer<typeof stateSchema> & { keep: { password: string; token: string } };

const bucketName = z.string().regex(/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);
const envSchema = z
  .object({
    TULIPFARM_DATABASE_ADMIN_URL: z.url({ protocol: /^postgres(ql)?$/ }),
    TULIPFARM_DATABASE_HOST: z
      .string()
      .regex(/^[A-Za-z0-9.-]+(:\d+)?$/)
      .optional(),
    TULIPFARM_OBJECT_STORAGE_ENDPOINT: z.url({ protocol: /^https?$/ }).optional(),
    TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID: z.string().min(1).optional(),
    TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    TULIPFARM_OBJECT_STORAGE_BUCKET: bucketName.optional(),
    TULIPFARM_OBJECT_STORAGE_SOUL_BUCKET: bucketName.optional(),
    TULIPFARM_OBJECT_STORAGE_FILES_BUCKET: bucketName.default('tulipfarm-files'),
    TULIPFARM_OBJECT_STORAGE_REGION: z.string().min(1).optional(),
  })
  .refine(env => !env.TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID === !env.TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY, {
    path: ['TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY'],
  })
  .refine(env => env.TULIPFARM_OBJECT_STORAGE_ENDPOINT || env.TULIPFARM_OBJECT_STORAGE_REGION, {
    path: ['TULIPFARM_OBJECT_STORAGE_REGION'],
  });

class SetupError extends Error {}

async function loadState(path: string): Promise<State> {
  try {
    const state = stateSchema.parse(JSON.parse(await readFile(path, 'utf8')));
    if (state.keep) return { ...state, keep: state.keep };
    const upgraded = { ...state, keep: { password: randomHex(), token: randomHex() } };
    await writeFile(path, `${JSON.stringify(upgraded, null, 2)}\n`, { mode: 0o600 });
    return upgraded;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new SetupError(`${path} is unreadable or invalid. Restore it from backup; do not delete it.`);
  }
  const state: State = {
    version: 1,
    keys: generateKeys(),
    releaseLogins: releaseLoginPasswords(),
    betterAuthSecret: randomHex(),
    roles: { owner: randomHex(), application: randomHex(), temporal: randomHex(), email: randomHex() },
    keep: { password: randomHex(), token: randomHex() },
  };
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return state;
}

function withDatabase(url: string, database: string) {
  const parsed = new URL(url);
  parsed.pathname = `/${database}`;
  return parsed.href;
}

async function historyPassword(directory: string) {
  if (process.env.HISTORY_READER_PASSWORD !== undefined) return process.env.HISTORY_READER_PASSWORD;
  const path = join(directory, 'password');
  try {
    return hex.parse(await readFile(path, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new SetupError('Restore the private history password from backup.');
  }
  const password = randomHex();
  await writeFile(path, password, { mode: 0o600, flag: 'wx' });
  return password;
}

async function main() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      'api-out': { type: 'string' },
      'history-out': { type: 'string' },
      help: { type: 'boolean' },
    },
    strict: true,
  });
  if (values.help) {
    process.stdout.write(help);
    return;
  }
  if (!values.out) throw new SetupError('Set --out DIR. Run with --help for usage.');
  loadSecretFiles();
  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const names = [...new Set(parsed.error.issues.map(issue => String(issue.path[0])))].join(', ');
    throw new SetupError(`Missing or invalid environment: ${names}. Run with --help for usage.`);
  }
  const env = parsed.data;
  process.env.WORKSPACE_STORAGE_CAPABILITY = 'isolated-v1';

  const out = resolve(values.out);
  await mkdir(out, { recursive: true, mode: 0o700 });
  const state = await loadState(join(out, 'state.json'));
  const historyOut = resolve(values['history-out'] ?? join(out, 'history'));
  await mkdir(historyOut, { recursive: true, mode: 0o700 });
  const historyReader = await historyPassword(historyOut);

  const adminUrl = env.TULIPFARM_DATABASE_ADMIN_URL;
  const admin = new URL(adminUrl);
  const endpoint: DatabaseEndpoint = {
    host: env.TULIPFARM_DATABASE_HOST ?? admin.host,
    database: 'tulipfarm',
    search: admin.search,
  };
  const objectStorage: ObjectStorage = {
    endpoint: env.TULIPFARM_OBJECT_STORAGE_ENDPOINT,
    region: env.TULIPFARM_OBJECT_STORAGE_REGION,
    soulBucket: env.TULIPFARM_OBJECT_STORAGE_SOUL_BUCKET ?? env.TULIPFARM_OBJECT_STORAGE_BUCKET ?? 'tulipfarm-soul',
    filesBucket: env.TULIPFARM_OBJECT_STORAGE_FILES_BUCKET,
    accessKeyId: env.TULIPFARM_OBJECT_STORAGE_ACCESS_KEY_ID,
    secretAccessKey: env.TULIPFARM_OBJECT_STORAGE_SECRET_ACCESS_KEY,
  };

  step('Creating roles and databases');
  await retryCatalogContention(() =>
    bootstrap(adminUrl, {
      owner: state.roles.owner,
      application: state.roles.application,
      temporal: state.roles.temporal,
      historyReader,
    }),
  );

  const appAdmin = await connect(withDatabase(adminUrl, 'tulipfarm'));
  try {
    step('Installing extensions');
    await retryCatalogContention(() => installExtensions(appAdmin, false));
    step('Applying migrations');
    const owner = await connect(databaseUrl({ ...endpoint, host: admin.host }, 'tulipfarm_owner', state.roles.owner));
    try {
      await loadDatabaseExtensions();
      await retryCatalogContention(() => migrate(owner, fileURLToPath(new URL('../migrations/', import.meta.url))));
    } finally {
      await owner.end();
    }
    step('Configuring isolated workspace storage logins');
    const started = performance.now();
    let attempt = 0;
    try {
      await retryCatalogContention(() => {
        attempt++;
        return configureReleaseLogins(
          appAdmin,
          'tulipfarm',
          state.releaseLogins,
          ({ capability, elapsedMs, succeeded }) =>
            step(
              `Storage login ${capability} attempt ${attempt} ${succeeded ? 'completed' : 'failed'} in ${elapsedMs} ms`,
            ),
        );
      });
    } finally {
      step(`Storage login setup elapsed ${Math.round(performance.now() - started)} ms over ${attempt} attempt(s)`);
    }
    step('Configuring the email delivery login');
    await retryCatalogContention(async () => {
      if ((await inspectEmailLogin(appAdmin)) === 'absent') await createEmailLogin(appAdmin, state.roles.email);
    });
  } finally {
    await appAdmin.end();
  }

  const emailUrl = databaseUrl(endpoint, productEmailRole, state.roles.email);
  const email = await connect(
    databaseUrl({ ...endpoint, host: admin.host }, productEmailRole, state.roles.email),
  ).catch(() => {
    throw new SetupError(
      'The existing email delivery login does not accept the stored password. Restore state.json from backup.',
    );
  });
  await email.end();

  step('Creating the Keep memory database');
  await retryCatalogContention(() => ensureKeepDatabase(adminUrl, state.keep.password));

  step('Creating the object storage buckets');
  await ensureBuckets(objectStorage);

  step('Writing environment files');
  const services = serviceEnvironments({
    keys: state.keys,
    keyId: 'v1',
    passwords: state.releaseLogins,
    endpoint,
    objectStorage,
    databaseUrl: databaseUrl(endpoint, 'tulipfarm', state.roles.application),
  });
  const generator = 'pnpm self-host:setup';
  for (const [name, value] of Object.entries({
    DATABASE_URL: databaseUrl(endpoint, historyReaderRole, historyReader),
    WORKSPACE_RUNTIME_KEY: state.keys.runtime,
    INTEGRATION_CREDENTIAL_KEY: state.keys.integration,
  }))
    await writeFile(join(historyOut, name), value, { mode: 0o600 });
  const keep = { KEEP_ENDPOINT: 'http://keep:7357', KEEP_TOKEN: state.keep.token };
  const apiOut = values['api-out'] ? resolve(values['api-out']) : out;
  await mkdir(apiOut, { recursive: true, mode: 0o700 });
  await writeEnvFile(join(apiOut, 'api.env'), generator, {
    ...services.api,
    ...keep,
    BETTER_AUTH_SECRET: state.betterAuthSecret,
  });
  await writeEnvFile(join(out, 'worker.env'), generator, {
    ...services.worker,
    ...keep,
    EMAIL_DELIVERY_DATABASE_URL: emailUrl,
  });
  await writeEnvFile(join(out, 'storage-worker.env'), generator, services.storageWorker);
  await writeEnvFile(join(out, 'render-worker.env'), generator, services.renderWorker);
  const keepEnv = join(out, 'keep.env');
  await writeEnvFile(keepEnv, generator, {
    KEEP_POSTGRES_URL: databaseUrl(
      { ...endpoint, database: 'keep', search: admin.searchParams.has('sslmode') ? admin.search : '?sslmode=disable' },
      'keep',
      state.keep.password,
    ),
    KEEP_API_TOKEN: state.keep.token,
  });
  await chmod(keepEnv, 0o644);
  const [temporalHost, temporalPort = '5432'] = endpoint.host.split(':');
  const tls = ['require', 'verify-ca', 'verify-full'].includes(admin.searchParams.get('sslmode') ?? '');
  await writeEnvFile(join(out, 'temporal.env'), generator, {
    DB: 'postgres12',
    DB_PORT: temporalPort,
    POSTGRES_SEEDS: temporalHost!,
    POSTGRES_USER: 'temporal',
    POSTGRES_PWD: state.roles.temporal,
    SQL_PLUGIN: 'postgres12',
    SQL_HOST: temporalHost!,
    SQL_PORT: temporalPort,
    SQL_USER: 'temporal',
    SQL_PASSWORD: state.roles.temporal,
    ...(tls
      ? { SQL_TLS: 'true', SQL_TLS_ENABLED: 'true', SQL_HOST_VERIFICATION: 'true', SQL_HOST_NAME: temporalHost! }
      : {}),
  });
  process.stdout.write(`Self-hosted storage is ready. Generated files are in ${out}.\n`);
}

function step(message: string) {
  process.stdout.write(`${message}.\n`);
}

main().catch((error: unknown) => {
  if (
    error instanceof Error &&
    [SetupError, SecretFileError, DatabaseError, ProductReleaseError, StorageReleaseError].some(
      type => error instanceof type,
    )
  )
    process.stderr.write(`${error.message}\n`);
  else {
    const code =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string' &&
      /^[A-Za-z0-9_]+$/.test(error.code)
        ? ` (${error.code})`
        : '';
    const name = error instanceof Error && /^[A-Za-z]+$/.test(error.name) ? ` ${error.name}` : '';
    process.stderr.write(
      `Self-host setup failed${name}${code}. Check the database and object storage endpoints, then rerun; credentials were not printed.\n`,
    );
  }
  process.exitCode = 1;
});
