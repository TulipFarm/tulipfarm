import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.ts';
import { discoverHostCredentials } from '../src/discovery.ts';
import { buildLocalModelCatalog, formatEnvFile, maskSecret, parseEnvFile } from '../src/env-file.ts';
import type { CliRuntime, ExecFn, FetchFn, PromptApi } from '../src/types.ts';

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

const silentPrompt: PromptApi = {
  confirm: async (_q, defaultYes = true) => defaultYes,
  input: async (_q, defaultValue = '') => defaultValue,
  secret: async () => '',
};

test('maskSecret and env-file round-trip preserve values cleanly', () => {
  assert.equal(maskSecret('sk-ant-api03-abcdefgh1234'), 'sk-ant...1234');
  assert.equal(maskSecret('short'), '****');
  const formatted = formatEnvFile({
    SIMPLE: 'abc123',
    JSON_VAL: '{"version":1,"models":[]}',
    EMPTY: '',
    MISSING: undefined,
  });
  const parsed = parseEnvFile(formatted);
  assert.equal(parsed.SIMPLE, 'abc123');
  assert.equal(parsed.JSON_VAL, '{"version":1,"models":[]}');
  assert.equal('EMPTY' in parsed, false);
  assert.equal('MISSING' in parsed, false);
});

test('buildLocalModelCatalog emits valid unmetered catalog and explicit ;http endpoint rules', () => {
  const built = buildLocalModelCatalog([
    {
      kind: 'ollama',
      label: 'Ollama',
      port: 11434,
      endpointHost: 'host.docker.internal',
      models: ['llama3.2:latest', 'qwen2.5-coder:7b'],
    },
  ]);
  const parsed = JSON.parse(built.modelCatalogJson) as {
    version: number;
    providers: Record<string, { endpoint: string }>;
    models: Array<{ id: string; default?: boolean; pricing: string }>;
  };
  assert.equal(parsed.version, 1);
  assert.equal(parsed.providers['local-ollama']?.endpoint, 'http://host.docker.internal:11434/v1/');
  assert.equal(parsed.models.length, 2);
  assert.equal(parsed.models[0]?.default, true);
  assert.equal(parsed.models[0]?.pricing, 'unmetered');
  assert.equal(built.modelEndpointHosts, 'host.docker.internal:11434;http');
  assert.equal(built.dummyKeyEnv.LOCAL_OLLAMA_API_KEY, 'local-no-key-required');
});

test('discoverHostCredentials detects env keys, gh status without reading token, codex hint, and Ollama', async () => {
  const fakeHome = createTempDir('tf-cli-home-');
  mkdirSync(join(fakeHome, '.codex'), { recursive: true });
  writeFileSync(join(fakeHome, '.codex', 'auth.json'), '{"refresh_token":"never-read"}');
  const execCalls: string[] = [];
  const exec: ExecFn = async (cmd, args) => {
    execCalls.push(`${cmd} ${args.join(' ')}`);
    if (cmd === 'gh' && args[0] === 'auth' && args[1] === 'status') {
      return { code: 0, stdout: 'Logged in to github.com account octocat (keyring)', stderr: '' };
    }
    return { code: 1, stdout: '', stderr: '' };
  };
  const fetchFn: FetchFn = async url => {
    if (url.endsWith(':11434/api/version')) return Response.json({ version: '0.6.0' });
    if (url.endsWith(':11434/api/tags')) return Response.json({ models: [{ name: 'llama3.2:latest' }] });
    throw new Error('connection refused');
  };
  try {
    const report = await discoverHostCredentials({
      env: { ANTHROPIC_API_KEY: 'sk-ant-api03-secret9999' },
      homeDir: fakeHome,
      exec,
      fetch: fetchFn,
    });
    assert.equal(report.apiKeys.length, 1);
    assert.equal(report.apiKeys[0]?.masked, 'sk-ant...9999');
    assert.deepEqual(report.copilot, { available: true, account: 'octocat' });
    assert.equal(execCalls.includes('gh auth token'), false);
    assert.equal(report.codexHint, true);
    assert.equal(report.localServers.length, 1);
    assert.deepEqual(report.localServers[0]?.models, ['llama3.2:latest']);
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('web, promote, and reset manage ~/.tulipfarm with 0600 secrets and preserve volumes on promote', async () => {
  const fakeHome = createTempDir('tf-cli-e2e-');
  const dockerCommands: string[][] = [];
  const logs: string[] = [];
  const runtime: Partial<CliRuntime> = {
    env: { ANTHROPIC_API_KEY: 'sk-ant-api03-testkey1234' },
    homeDir: fakeHome,
    cwd: process.cwd(),
    isTTY: false,
    prompt: silentPrompt,
    out: line => logs.push(line),
    err: line => logs.push(line),
    findAvailablePort: async preferred => preferred,
    exec: async (cmd, args) => {
      if (cmd === 'docker') {
        dockerCommands.push([...args]);
        return { code: 0, stdout: '27.0.0', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    },
    fetch: async url => {
      if (url.endsWith('/v1/health')) return new Response('ok', { status: 200 });
      throw new Error('unreachable');
    },
  };

  try {
    const upCode = await runCli(['web', '--yes', '--no-open', '--port', '3099'], runtime);
    assert.equal(upCode, 0);

    const tfHome = join(fakeHome, '.tulipfarm');
    const envPath = join(tfHome, '.env');
    assert.equal(existsSync(envPath), true);
    assert.equal(statSync(envPath).mode & 0o777, 0o600);

    const initialEnv = parseEnvFile(readFileSync(envPath, 'utf8'));
    assert.equal(initialEnv.TULIPFARM_LOCAL_MODE, 'true');
    assert.equal(initialEnv.TULIPFARM_SITE_ADDRESS, ':80');
    assert.equal(initialEnv.TULIPFARM_PUBLIC_URL, 'http://127.0.0.1:3099');
    assert.equal(initialEnv.ANTHROPIC_API_KEY, 'sk-ant-api03-testkey1234');
    assert.ok(initialEnv.POSTGRES_PASSWORD);

    const localOverride = readFileSync(join(tfHome, 'compose.override.yaml'), 'utf8');
    assert.match(localOverride, /127\.0\.0\.1:3099:80/);
    assert.match(localOverride, /127\.0\.0\.1:1455:1455/);

    const promoteCode = await runCli(['promote', '--domain', 'app.acme.com', '--yes'], runtime);
    assert.equal(promoteCode, 0);

    const promotedEnv = parseEnvFile(readFileSync(envPath, 'utf8'));
    assert.equal(promotedEnv.TULIPFARM_LOCAL_MODE, 'false');
    assert.equal(promotedEnv.TULIPFARM_SITE_ADDRESS, 'app.acme.com');
    assert.equal(promotedEnv.TULIPFARM_PUBLIC_URL, 'https://app.acme.com');
    assert.equal(promotedEnv.POSTGRES_PASSWORD, initialEnv.POSTGRES_PASSWORD);
    const composeSource = readFileSync(join(tfHome, 'compose.yaml'), 'utf8');
    for (const match of composeSource.matchAll(/\$\{([A-Z0-9_]+):\?/g)) {
      const requiredKey = match[1];
      assert.ok(requiredKey && initialEnv[requiredKey], `Missing required compose env var: ${requiredKey}`);
    }

    assert.equal(promotedEnv.BETTER_AUTH_SECRET, initialEnv.BETTER_AUTH_SECRET);

    const teamOverride = readFileSync(join(tfHome, 'compose.override.yaml'), 'utf8');
    assert.match(teamOverride, /80:80/);
    assert.match(teamOverride, /443:443/);

    const blockedReset = await runCli(['reset'], runtime);
    assert.equal(blockedReset, 1);
    assert.equal(existsSync(tfHome), true);

    const confirmedReset = await runCli(['reset', '--confirm'], runtime);
    assert.equal(confirmedReset, 0);
    assert.equal(existsSync(tfHome), false);
    assert.ok(dockerCommands.some(args => args.includes('down') && args.includes('-v')));
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('web auto-selects free ports when 3080 or 8233 are already in use', async () => {
  const fakeHome = createTempDir('tf-cli-ports-');
  const logs: string[] = [];
  const runtime: Partial<CliRuntime> = {
    env: {},
    homeDir: fakeHome,
    cwd: process.cwd(),
    isTTY: false,
    prompt: silentPrompt,
    out: line => logs.push(line),
    err: line => logs.push(line),
    findAvailablePort: async preferred => (preferred === 3080 ? 3081 : preferred === 8233 ? 8234 : preferred),
    exec: async (cmd, args) => {
      if (cmd === 'docker') {
        if (args.includes('ps')) return { code: 0, stdout: '', stderr: '' };
        return { code: 0, stdout: '27.0.0', stderr: '' };
      }
      return { code: 1, stdout: '', stderr: '' };
    },
    fetch: async url => {
      if (url === 'http://127.0.0.1:3081/v1/health') return new Response('ok', { status: 200 });
      throw new Error('unreachable');
    },
  };
  try {
    const code = await runCli(['web', '--yes', '--no-open'], runtime);
    assert.equal(code, 0);
    const tfHome = join(fakeHome, '.tulipfarm');
    const envParsed = parseEnvFile(readFileSync(join(tfHome, '.env'), 'utf8'));
    assert.equal(envParsed.TULIPFARM_PUBLIC_URL, 'http://127.0.0.1:3081');
    assert.equal(envParsed.TEMPORAL_UI_PORT, '8234');
    const override = readFileSync(join(tfHome, 'compose.override.yaml'), 'utf8');
    assert.match(override, /127\.0\.0\.1:3081:80/);
    assert.ok(logs.some(line => line.includes('Port 3080 is in use; using 3081.')));
    assert.ok(logs.some(line => line.includes('Temporal UI port 8233 is in use; using 8234.')));
  } finally {
    rmSync(fakeHome, { recursive: true, force: true });
  }
});
