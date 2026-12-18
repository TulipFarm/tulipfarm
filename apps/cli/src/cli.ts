#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import {
  runAuthCommand,
  runDoctorCommand,
  runLogsCommand,
  runPromoteCommand,
  runResetCommand,
  runStatusCommand,
  runStopCommand,
  runUpCommand,
  runUpgradeCommand,
} from './commands.ts';
import type { CliRuntime, CommandFlags, ExecFn, PromptApi } from './types.ts';

const VERSION = '0.1.0';

const HELP_TEXT = `TulipFarm CLI v${VERSION}

Usage:
  tulipfarm [command] [options]

Commands:
  web, up         Start TulipFarm locally and open the browser (default)
  stop, down      Stop containers (preserves all data volumes)
  status          Show mode, URL, health, and container status
  logs [service]  Tail container logs
  auth            Re-run credential discovery and update AI providers
  promote         Promote local single-user setup to small-team HTTPS mode
  upgrade         Pull latest images and restart
  doctor          Check Docker, permissions, and health
  reset           Stop and delete all local data and volumes (requires --confirm)

Options:
  --port <n>            Local port for web UI (default: 3080)
  --no-open             Do not open the browser after startup
  --profiles <list>     Comma-separated Compose profiles (e.g. search,browser,render)
  --yes, -y             Accept defaults without interactive prompts
  --reconfigure         Re-run credential wizard on start
  --build-from-source   Build images from local TulipFarm git checkout
  --domain <host>       Target domain for \`tulipfarm promote\`
  --confirm             Confirm destructive \`tulipfarm reset\`
  -h, --help            Show this help message
  -v, --version         Show version
`;

const defaultExec: ExecFn = (command, args, options) =>
  new Promise(resolve => {
    const stdio = options?.stdio ?? 'pipe';
    const child = spawn(command, [...args], {
      cwd: options?.cwd,
      env: options?.env ?? process.env,
      stdio: stdio === 'inherit' ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    if (stdio !== 'inherit') {
      child.stdout?.on('data', chunk => {
        stdout += String(chunk);
      });
      child.stderr?.on('data', chunk => {
        stderr += String(chunk);
      });
    }
    child.on('error', error => {
      resolve({ code: 1, stdout, stderr: error.message });
    });
    child.on('close', code => {
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

function createTerminalPrompt(): PromptApi {
  const ask = async (label: string): Promise<string> => {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await rl.question(label);
    } finally {
      rl.close();
    }
  };
  return {
    async confirm(question, defaultYes = true) {
      const hint = defaultYes ? '[Y/n]' : '[y/N]';
      const answer = (await ask(`${question} ${hint} `)).trim().toLowerCase();
      if (!answer) return defaultYes;
      return answer === 'y' || answer === 'yes';
    },
    async input(question, defaultValue) {
      const suffix = defaultValue ? ` [${defaultValue}]` : '';
      const answer = (await ask(`${question}${suffix}: `)).trim();
      return answer || defaultValue || '';
    },
    async secret(question) {
      return (await ask(`${question}: `)).trim();
    },
  };
}

export async function runCli(argv: readonly string[], runtimeOverrides?: Partial<CliRuntime>): Promise<number> {
  const parsed = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      port: { type: 'string' },
      'no-open': { type: 'boolean', default: false },
      profiles: { type: 'string' },
      yes: { type: 'boolean', short: 'y', default: false },
      reconfigure: { type: 'boolean', default: false },
      'build-from-source': { type: 'boolean', default: false },
      domain: { type: 'string' },
      confirm: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'v', default: false },
    },
  });

  const runtime: CliRuntime = {
    env: process.env,
    homeDir: homedir(),
    platform: process.platform,
    cwd: process.cwd(),
    exec: defaultExec,
    fetch: globalThis.fetch,
    prompt: createTerminalPrompt(),
    out: line => console.log(line),
    err: line => console.error(line),
    isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ...runtimeOverrides,
  };

  if (parsed.values.help) {
    runtime.out(HELP_TEXT.trimEnd());
    return 0;
  }
  if (parsed.values.version) {
    runtime.out(VERSION);
    return 0;
  }

  const portNum = parsed.values.port ? Number.parseInt(parsed.values.port, 10) : undefined;
  if (parsed.values.port !== undefined && (!Number.isInteger(portNum) || portNum! < 1 || portNum! > 65535)) {
    runtime.err(`Invalid --port value "${parsed.values.port}".`);
    return 1;
  }

  const profiles = parsed.values.profiles
    ? parsed.values.profiles
        .split(',')
        .map(item => item.trim())
        .filter(Boolean)
    : [];

  const [command = 'web', subArg] = parsed.positionals;
  const flags: CommandFlags = {
    noOpen: Boolean(parsed.values['no-open']),
    yes: Boolean(parsed.values.yes),
    port: portNum,
    profiles,
    buildFromSource: Boolean(parsed.values['build-from-source']),
    reconfigure: Boolean(parsed.values.reconfigure),
    confirm: Boolean(parsed.values.confirm),
    domain: parsed.values.domain,
    service: subArg,
  };

  switch (command) {
    case 'web':
    case 'up':
      return runUpCommand(runtime, flags);
    case 'stop':
    case 'down':
      return runStopCommand(runtime);
    case 'status':
      return runStatusCommand(runtime);
    case 'logs':
      return runLogsCommand(runtime, flags);
    case 'auth':
      return runAuthCommand(runtime, flags);
    case 'promote':
      return runPromoteCommand(runtime, flags);
    case 'upgrade':
      return runUpgradeCommand(runtime);
    case 'doctor':
      return runDoctorCommand(runtime);
    case 'reset':
      return runResetCommand(runtime, flags);
    default:
      runtime.err(`Unknown command "${command}". Run \`tulipfarm --help\` for usage.`);
      return 1;
  }
}

const isDirect = process.argv[1] && new URL(import.meta.url).pathname.endsWith(process.argv[1].replace(/^\.\//, ''));
if (isDirect || process.argv[1]?.endsWith('/tulipfarm') || process.argv[1]?.endsWith('/cli.js')) {
  runCli(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
