import { existsSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { discoverHostCredentials, readGitHubCopilotToken } from './discovery.ts';
import {
  buildComposeArgs,
  checkDocker,
  findAvailablePort as defaultFindAvailablePort,
  isServiceRunning,
  openBrowser,
  waitForHealth,
} from './docker.ts';
import { buildLocalModelCatalog } from './env-file.ts';
import {
  DEFAULT_LOCAL_PORT,
  ensureSecrets,
  locateSourceRepoRoot,
  locateTemplatesDir,
  materializeHome,
  readExistingEnv,
  readLauncherConfig,
  resolveTulipfarmHome,
} from './home.ts';
import type { CliRuntime, CommandFlags, DetectedLocalServer, DiscoveryReport, LauncherConfig } from './types.ts';

function publicUrlFor(config: LauncherConfig): string {
  if (config.mode === 'team' && config.domain) return `https://${config.domain}`;
  return `http://127.0.0.1:${config.port}`;
}

async function runCredentialWizard(
  runtime: CliRuntime,
  report: DiscoveryReport,
  flags: CommandFlags,
  existingEnv: Record<string, string>,
): Promise<{ readonly envPatch: Record<string, string | undefined>; readonly providers: readonly string[] }> {
  const envPatch: Record<string, string | undefined> = {};
  const providers: string[] = [];

  if (flags.yes || !runtime.isTTY) {
    for (const key of report.apiKeys) {
      envPatch[key.envVar] = key.value;
      providers.push(key.provider);
    }
    const readyLocalServers = report.localServers.filter(server => server.models.length > 0);
    if (readyLocalServers.length > 0) {
      const built = buildLocalModelCatalog(readyLocalServers);
      envPatch.MODEL_CATALOG = built.modelCatalogJson;
      envPatch.MODEL_ENDPOINT_HOSTS = built.modelEndpointHosts;
      Object.assign(envPatch, built.dummyKeyEnv);
      for (const server of readyLocalServers) providers.push(server.kind);
    }
    if (providers.length === 0) {
      envPatch.TULIPFARM_ALLOW_PLAN_ONLY_MODELS = 'true';
    }
    return { envPatch, providers };
  }

  runtime.out('');
  runtime.out('Scanning local environment for AI credentials and model servers...');

  for (const key of report.apiKeys) {
    const ok = await runtime.prompt.confirm(
      `Found ${key.label} API key in ${key.envVar} (${key.masked}). Use it with TulipFarm?`,
      true,
    );
    if (ok) {
      envPatch[key.envVar] = key.value;
      providers.push(key.provider);
    }
  }

  if (report.copilot.available) {
    const accountLabel = report.copilot.account ? ` (${report.copilot.account})` : '';
    const ok = await runtime.prompt.confirm(
      `Found GitHub CLI session${accountLabel}. Connect GitHub Copilot using \`gh auth token\`? (Note: gh tokens carry your full gh CLI scopes; you can instead paste a scoped GitHub PAT in Settings later.)`,
      false,
    );
    if (ok) {
      const token = await readGitHubCopilotToken(runtime.exec);
      if (token) {
        envPatch.TULIPFARM_LOCAL_COPILOT_TOKEN = token;
        envPatch.TULIPFARM_ALLOW_PLAN_ONLY_MODELS = 'true';
        providers.push('copilot');
      } else {
        runtime.out('Could not read token from `gh auth token`; skipping GitHub Copilot.');
      }
    }
  }

  const selectedLocalServers: DetectedLocalServer[] = [];
  for (const server of report.localServers) {
    const modelSummary = server.models.length > 0 ? server.models.slice(0, 4).join(', ') : 'no models pulled yet';
    const ok = await runtime.prompt.confirm(
      `Found local ${server.label} on port ${server.port} (${modelSummary}). Connect it?`,
      server.models.length > 0,
    );
    if (ok && server.models.length > 0) {
      selectedLocalServers.push(server);
      providers.push(server.kind);
    } else if (ok) {
      runtime.out(
        `Pull a model in ${server.label} first (e.g. \`ollama pull llama3.2\`), then run \`tulipfarm auth\`.`,
      );
    }
  }

  if (selectedLocalServers.length > 0) {
    const built = buildLocalModelCatalog(selectedLocalServers);
    envPatch.MODEL_CATALOG = built.modelCatalogJson;
    envPatch.MODEL_ENDPOINT_HOSTS = built.modelEndpointHosts;
    Object.assign(envPatch, built.dummyKeyEnv);
  }

  if (report.codexHint) {
    runtime.out(
      'Detected local ChatGPT/Codex CLI session. For safety, TulipFarm never copies Codex refresh tokens; click "Sign in with ChatGPT" in Settings -> Models once TulipFarm opens.',
    );
  }

  if (
    providers.length === 0 &&
    !existingEnv.ANTHROPIC_API_KEY &&
    !existingEnv.OPENAI_API_KEY &&
    !existingEnv.GEMINI_API_KEY &&
    !existingEnv.XAI_API_KEY
  ) {
    runtime.out('');
    runtime.out(
      'No AI provider selected yet. You can paste an API key now or connect ChatGPT / Copilot / BYOK in the UI.',
    );
    const pasteKey = await runtime.prompt.confirm('Paste an Anthropic or OpenAI API key now?', false);
    if (pasteKey) {
      const providerChoice = (await runtime.prompt.input('Provider (anthropic/openai/google/xai)', 'anthropic'))
        .trim()
        .toLowerCase();
      const envVarMap: Record<string, string> = {
        anthropic: 'ANTHROPIC_API_KEY',
        openai: 'OPENAI_API_KEY',
        google: 'GEMINI_API_KEY',
        xai: 'XAI_API_KEY',
      };
      const targetVar = envVarMap[providerChoice];
      if (targetVar) {
        const keyVal = (await runtime.prompt.secret(`Enter ${targetVar}`)).trim();
        if (keyVal) {
          envPatch[targetVar] = keyVal;
          providers.push(providerChoice);
        }
      }
    }
    if (providers.length === 0) {
      envPatch.TULIPFARM_ALLOW_PLAN_ONLY_MODELS = 'true';
    }
  }

  return { envPatch, providers };
}

async function resolveTemporalUiPort(
  runtime: CliRuntime,
  tulipfarmHome: string,
  existingConfig: LauncherConfig | null,
  existingEnv: Record<string, string>,
): Promise<string> {
  const explicitTemporalUiPort = runtime.env.TEMPORAL_UI_PORT?.trim();
  if (explicitTemporalUiPort) {
    return explicitTemporalUiPort;
  }
  const probePort = runtime.findAvailablePort ?? defaultFindAvailablePort;
  const parsedExisting = Number.parseInt(existingEnv.TEMPORAL_UI_PORT ?? '', 10);
  const preferredTemporalUiPort = Number.isInteger(parsedExisting) && parsedExisting > 0 ? parsedExisting : 8233;
  const temporalUiRunning = existingConfig
    ? await isServiceRunning(tulipfarmHome, existingConfig, 'temporal-ui', runtime.exec)
    : false;
  const temporalUiPort = temporalUiRunning ? preferredTemporalUiPort : await probePort(preferredTemporalUiPort);
  if (temporalUiPort !== preferredTemporalUiPort) {
    runtime.out(`Temporal UI port ${preferredTemporalUiPort} is in use; using ${temporalUiPort}.`);
  }
  return String(temporalUiPort);
}

export async function runUpCommand(runtime: CliRuntime, flags: CommandFlags): Promise<number> {
  const docker = await checkDocker(runtime.exec);
  if (!docker.ok) {
    runtime.err(docker.error ?? 'Docker check failed.');
    return 1;
  }

  const tulipfarmHome = resolveTulipfarmHome(runtime.env, runtime.homeDir);
  const templatesDir = locateTemplatesDir(runtime.cwd);
  const existingConfig = readLauncherConfig(tulipfarmHome);
  const existingEnv = readExistingEnv(tulipfarmHome);
  const firstRun = !existingConfig;

  const mode = existingConfig?.mode ?? 'local';
  const probePort = runtime.findAvailablePort ?? defaultFindAvailablePort;
  const preferredPort = flags.port ?? existingConfig?.port ?? DEFAULT_LOCAL_PORT;
  const webAlreadyRunning =
    existingConfig && !flags.port ? await isServiceRunning(tulipfarmHome, existingConfig, 'web', runtime.exec) : false;
  const port = mode === 'local' && !flags.port && !webAlreadyRunning ? await probePort(preferredPort) : preferredPort;
  if (mode === 'local' && !flags.port && port !== preferredPort) {
    runtime.out(`Port ${preferredPort} is in use; using ${port}.`);
  }

  const requestedProfiles = flags.profiles.length > 0 ? flags.profiles : (existingConfig?.profiles ?? ['temporal']);
  const profiles =
    existingEnv.TEMPORAL_ADDRESS || requestedProfiles.includes('temporal')
      ? requestedProfiles
      : ['temporal', ...requestedProfiles];
  const buildFromSource = flags.buildFromSource || (existingConfig?.buildFromSource ?? false);
  const repoRoot = buildFromSource
    ? (existingConfig?.repoRoot ?? locateSourceRepoRoot(runtime.cwd) ?? undefined)
    : undefined;
  if (buildFromSource && !repoRoot) {
    runtime.err('--build-from-source requires running inside a TulipFarm git checkout.');
    return 1;
  }

  let envEntries: Record<string, string | undefined> = ensureSecrets(existingEnv);
  let configuredProviders: readonly string[] = existingConfig?.configuredProviders ?? [];

  if (firstRun || flags.reconfigure) {
    const report = await discoverHostCredentials({
      env: runtime.env,
      homeDir: runtime.homeDir,
      exec: runtime.exec,
      fetch: runtime.fetch,
    });
    const wizard = await runCredentialWizard(runtime, report, flags, existingEnv);
    envEntries = { ...envEntries, ...wizard.envPatch };
    configuredProviders = wizard.providers;
  }

  if (profiles.includes('temporal')) {
    envEntries.TEMPORAL_UI_PORT = await resolveTemporalUiPort(runtime, tulipfarmHome, existingConfig, existingEnv);
  }

  const config: LauncherConfig = {
    version: 1,
    mode,
    port,
    domain: existingConfig?.domain,
    profiles,
    buildFromSource,
    repoRoot,
    configuredProviders,
  };

  if (mode === 'local') {
    envEntries.TULIPFARM_LOCAL_MODE = 'true';
    envEntries.TULIPFARM_SITE_ADDRESS = ':80';
    envEntries.TULIPFARM_PUBLIC_URL = `http://127.0.0.1:${port}`;
    envEntries.CHATGPT_OAUTH_CALLBACK_HOST = '0.0.0.0';
  }

  materializeHome({ tulipfarmHome, templatesDir, config, envEntries });

  const upSubcommand = buildFromSource ? ['up', '-d', '--build'] : ['up', '-d', '--pull', 'missing'];
  runtime.out(`Starting TulipFarm (${mode} mode) from ${tulipfarmHome}...`);
  const upResult = await runtime.exec('docker', buildComposeArgs(tulipfarmHome, config, upSubcommand), {
    stdio: 'inherit',
  });
  if (upResult.code !== 0) {
    runtime.err('Failed to start TulipFarm containers. Run `tulipfarm logs` for details.');
    return upResult.code || 1;
  }

  const url = publicUrlFor(config);
  runtime.out(`Waiting for TulipFarm health check at ${url}/v1/health...`);
  const healthy = await waitForHealth(url, 120_000, runtime.fetch);
  if (!healthy) {
    runtime.err(`Timed out waiting for ${url}/v1/health. Run \`tulipfarm logs api\` to inspect startup.`);
    return 1;
  }

  runtime.out('');
  runtime.out(`TulipFarm is ready at ${url}`);
  if (mode === 'local') {
    runtime.out('Signed in automatically as local owner. To share with a team later, run `tulipfarm promote`.');
  }
  if (!flags.noOpen) {
    await openBrowser(url, runtime.platform, runtime.exec);
  }
  return 0;
}

export async function runStopCommand(runtime: CliRuntime): Promise<number> {
  const tulipfarmHome = resolveTulipfarmHome(runtime.env, runtime.homeDir);
  const config = readLauncherConfig(tulipfarmHome);
  if (!config) {
    runtime.out(`No TulipFarm installation found in ${tulipfarmHome}.`);
    return 0;
  }
  const result = await runtime.exec('docker', buildComposeArgs(tulipfarmHome, config, ['down']), { stdio: 'inherit' });
  return result.code;
}

export async function runStatusCommand(runtime: CliRuntime): Promise<number> {
  const tulipfarmHome = resolveTulipfarmHome(runtime.env, runtime.homeDir);
  const config = readLauncherConfig(tulipfarmHome);
  if (!config) {
    runtime.out(`TulipFarm is not initialized in ${tulipfarmHome}. Run \`tulipfarm web\` to start.`);
    return 1;
  }
  const url = publicUrlFor(config);
  runtime.out(`Home:      ${tulipfarmHome}`);
  runtime.out(`Mode:      ${config.mode}`);
  runtime.out(`URL:       ${url}`);
  runtime.out(`Profiles:  ${config.profiles.length ? config.profiles.join(', ') : '(core)'}`);
  runtime.out(
    `Providers: ${config.configuredProviders.length ? config.configuredProviders.join(', ') : '(in-app / plan-only)'}`,
  );
  let healthLabel = 'unreachable';
  try {
    const res = await runtime.fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(2000) });
    healthLabel = res.ok ? 'healthy (200)' : `unhealthy (${res.status})`;
  } catch {
    void 0;
  }
  runtime.out(`Health:    ${healthLabel}`);
  const ps = await runtime.exec('docker', buildComposeArgs(tulipfarmHome, config, ['ps']), { stdio: 'inherit' });
  return ps.code;
}

export async function runLogsCommand(runtime: CliRuntime, flags: CommandFlags): Promise<number> {
  const tulipfarmHome = resolveTulipfarmHome(runtime.env, runtime.homeDir);
  const config = readLauncherConfig(tulipfarmHome);
  if (!config) {
    runtime.err(`No TulipFarm installation found in ${tulipfarmHome}.`);
    return 1;
  }
  const args = flags.service ? ['logs', '-f', flags.service] : ['logs', '-f'];
  const result = await runtime.exec('docker', buildComposeArgs(tulipfarmHome, config, args), { stdio: 'inherit' });
  return result.code;
}

export async function runAuthCommand(runtime: CliRuntime, flags: CommandFlags): Promise<number> {
  return runUpCommand(runtime, { ...flags, reconfigure: true, noOpen: true });
}

export async function runPromoteCommand(runtime: CliRuntime, flags: CommandFlags): Promise<number> {
  const tulipfarmHome = resolveTulipfarmHome(runtime.env, runtime.homeDir);
  const config = readLauncherConfig(tulipfarmHome);
  if (!config) {
    runtime.err(`No local TulipFarm installation found in ${tulipfarmHome}. Run \`tulipfarm web\` first.`);
    return 1;
  }

  const domain = (flags.domain ?? (await runtime.prompt.input('Public domain (e.g. app.acme.com)')))
    .trim()
    .toLowerCase();
  if (!domain || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(domain) || !domain.includes('.')) {
    runtime.err(`Invalid domain "${domain}". Provide a fully-qualified domain name such as app.acme.com.`);
    return 1;
  }

  const existingEnv = ensureSecrets(readExistingEnv(tulipfarmHome));
  const envEntries: Record<string, string | undefined> = {
    ...existingEnv,
    TULIPFARM_LOCAL_MODE: 'false',
    TULIPFARM_SITE_ADDRESS: domain,
    TULIPFARM_PUBLIC_URL: `https://${domain}`,
    TULIPFARM_LOCAL_COPILOT_TOKEN: undefined,
    TULIPFARM_LOCAL_CLAUDE_TOKEN: undefined,
    CHATGPT_OAUTH_CALLBACK_HOST: undefined,
  };

  if (!flags.yes && runtime.isTTY) {
    const authChoice = (await runtime.prompt.input('Email delivery for magic-link sign-in (smtp/resend/skip)', 'smtp'))
      .trim()
      .toLowerCase();
    if (authChoice === 'resend') {
      const apiKey = (await runtime.prompt.secret('RESEND_API_KEY')).trim();
      const from = (await runtime.prompt.input('EMAIL_FROM', `noreply@${domain}`)).trim();
      if (apiKey) envEntries.RESEND_API_KEY = apiKey;
      if (from) envEntries.EMAIL_FROM = from;
    } else if (authChoice === 'smtp') {
      const host = (await runtime.prompt.input('SMTP_HOST')).trim();
      const port = (await runtime.prompt.input('SMTP_PORT', '587')).trim();
      const user = (await runtime.prompt.input('SMTP_USER')).trim();
      const pass = (await runtime.prompt.secret('SMTP_PASS')).trim();
      const from = (await runtime.prompt.input('EMAIL_FROM', `noreply@${domain}`)).trim();
      if (host) envEntries.SMTP_HOST = host;
      if (port) envEntries.SMTP_PORT = port;
      if (user) envEntries.SMTP_USER = user;
      if (pass) envEntries.SMTP_PASS = pass;
      if (from) envEntries.EMAIL_FROM = from;
    }
  }

  const nextConfig: LauncherConfig = {
    ...config,
    mode: 'team',
    domain,
  };

  const templatesDir = locateTemplatesDir(runtime.cwd);
  materializeHome({ tulipfarmHome, templatesDir, config: nextConfig, envEntries });

  runtime.out(
    `Promoting TulipFarm to team mode at https://${domain} (preserving all Postgres, Garage, and Temporal volumes)...`,
  );
  const up = await runtime.exec('docker', buildComposeArgs(tulipfarmHome, nextConfig, ['up', '-d']), {
    stdio: 'inherit',
  });
  if (up.code !== 0) {
    runtime.err('Failed to restart TulipFarm in team mode. Check `tulipfarm logs web` for Caddy TLS details.');
    return up.code || 1;
  }

  runtime.out(`TulipFarm promoted to https://${domain}. Ensure DNS A/AAAA points here and ports 80/443 are open.`);
  return 0;
}

export async function runUpgradeCommand(runtime: CliRuntime): Promise<number> {
  const tulipfarmHome = resolveTulipfarmHome(runtime.env, runtime.homeDir);
  const config = readLauncherConfig(tulipfarmHome);
  if (!config) {
    runtime.err(`No TulipFarm installation found in ${tulipfarmHome}.`);
    return 1;
  }
  const templatesDir = locateTemplatesDir(runtime.cwd);
  const existingEnv = ensureSecrets(readExistingEnv(tulipfarmHome));
  const envEntries: Record<string, string | undefined> = { ...existingEnv };
  if (config.profiles.includes('temporal')) {
    envEntries.TEMPORAL_UI_PORT = await resolveTemporalUiPort(runtime, tulipfarmHome, config, existingEnv);
  }
  materializeHome({ tulipfarmHome, templatesDir, config, envEntries });

  if (!config.buildFromSource) {
    const pull = await runtime.exec('docker', buildComposeArgs(tulipfarmHome, config, ['pull']), { stdio: 'inherit' });
    if (pull.code !== 0) return pull.code;
  }
  const upArgs = config.buildFromSource ? ['up', '-d', '--build'] : ['up', '-d'];
  const up = await runtime.exec('docker', buildComposeArgs(tulipfarmHome, config, upArgs), { stdio: 'inherit' });
  if (up.code !== 0) return up.code;

  runtime.out('TulipFarm upgraded successfully.');
  return 0;
}

export async function runDoctorCommand(runtime: CliRuntime): Promise<number> {
  let ok = true;
  const docker = await checkDocker(runtime.exec);
  runtime.out(`Docker:      ${docker.ok ? 'OK' : `FAIL — ${docker.error}`}`);
  if (!docker.ok) ok = false;

  const tulipfarmHome = resolveTulipfarmHome(runtime.env, runtime.homeDir);
  const envPath = join(tulipfarmHome, '.env');
  if (existsSync(envPath)) {
    const mode = statSync(envPath).mode & 0o777;
    const permOk = mode === 0o600;
    runtime.out(`.env perms:  ${permOk ? 'OK (0600)' : `WARN (0${mode.toString(8)}, expected 0600)`}`);
  } else {
    runtime.out(`.env perms:  not initialized yet (${tulipfarmHome})`);
  }

  const config = readLauncherConfig(tulipfarmHome);
  if (config) {
    const url = publicUrlFor(config);
    runtime.out(`Mode:        ${config.mode} (${url})`);
    try {
      const res = await runtime.fetch(`${url}/v1/health`, { signal: AbortSignal.timeout(2000) });
      runtime.out(`Health:      ${res.ok ? 'OK (200)' : `FAIL (${res.status})`}`);
      if (!res.ok) ok = false;
    } catch {
      runtime.out('Health:      not running');
    }
  }
  return ok ? 0 : 1;
}

export async function runResetCommand(runtime: CliRuntime, flags: CommandFlags): Promise<number> {
  const tulipfarmHome = resolveTulipfarmHome(runtime.env, runtime.homeDir);
  if (!flags.confirm) {
    if (!runtime.isTTY) {
      runtime.err('Refusing to reset without --confirm in non-interactive mode.');
      return 1;
    }
    const typed = (
      await runtime.prompt.input('This deletes ALL local TulipFarm data and volumes. Type "reset" to continue')
    ).trim();
    if (typed !== 'reset') {
      runtime.out('Reset cancelled.');
      return 1;
    }
  }
  const config = readLauncherConfig(tulipfarmHome);
  if (config) {
    await runtime.exec('docker', buildComposeArgs(tulipfarmHome, config, ['down', '-v']), { stdio: 'inherit' });
  }
  if (existsSync(tulipfarmHome)) {
    rmSync(tulipfarmHome, { recursive: true, force: true });
  }
  runtime.out(`Removed ${tulipfarmHome} and all local TulipFarm volumes.`);
  return 0;
}
