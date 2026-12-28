import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import {
  resolveExecutionProfileForMemory,
  type ExecutionBackend,
  type ExecutionConfiguration,
  type ExecutionJob,
  type ExecutionSecret,
} from '@tulipfarm/execution-contract';
import { errorAttributes, log, observeChatDetail } from '@tulipfarm/observability';
import { codingPlanSecret, copilotPrefixCommand, copilotTokenPrefix, resolveCodingModel } from './coding-runs.ts';
import type { CodingAgent } from './coding-run-contracts.ts';
import {
  codingCreditsExhaustedMessage,
  codingUsageMarker,
  meteredBackend,
  piStreamMeter,
  type CodingMeter,
} from './coding-usage.ts';
import { piModelArgument, piModelsCommand, type PiRoute } from './pi-route.ts';

const appAuthoringSkillRoot = new URL('../skills/app-authoring/', import.meta.url);
let cachedAppAuthoringSkillFiles: Readonly<Record<string, string>> | null = null;

function loadAppAuthoringSkillFiles(): Readonly<Record<string, string>> {
  if (cachedAppAuthoringSkillFiles) return cachedAppAuthoringSkillFiles;
  const referencesRoot = new URL('references/', appAuthoringSkillRoot);
  cachedAppAuthoringSkillFiles = Object.freeze({
    '.agents/skills/app-authoring/SKILL.md': readFileSync(new URL('SKILL.md', appAuthoringSkillRoot), 'utf8'),
    ...(existsSync(referencesRoot)
      ? Object.fromEntries(
          readdirSync(referencesRoot, { withFileTypes: true })
            .filter(entry => entry.isFile() && entry.name.endsWith('.md'))
            .map(entry => entry.name)
            .sort()
            .map(file => [
              `.agents/skills/app-authoring/references/${file}`,
              readFileSync(new URL(file, referencesRoot), 'utf8'),
            ]),
        )
      : {}),
  });
  return cachedAppAuthoringSkillFiles;
}

function escapeHtmlAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export type AppHarnessKind = CodingAgent;

export const appHarnessLabels: Record<AppHarnessKind, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  copilot: 'GitHub Copilot',
  pi: 'TulipFarm Built-in (Pi)',
};

export const APP_TURN_TIMEOUT_MS = 10 * 60 * 1000;

export const APP_HARNESS_RESULT_MARKER = 'TULIPFARM_APP_TURN ';

const CLEANUP_TIMEOUT_MS = 10_000;
const ERROR_OUTPUT_CHARS = 2000;

export type AppHarnessUsage = {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUsd: number;
  readonly model?: string;
};

export type AppActivityEvent =
  | { readonly kind: 'thinking'; readonly text: string }
  | { readonly kind: 'tool_start'; readonly tool: string; readonly summary?: string }
  | { readonly kind: 'tool_end'; readonly tool: string; readonly ok: boolean }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'build'; readonly stage: 'typecheck' | 'build'; readonly ok: boolean; readonly output?: string }
  | { readonly kind: 'usage'; readonly usage: AppHarnessUsage }
  | { readonly kind: 'error'; readonly message: string };

export type AppHarnessTurnInput = {
  readonly workspaceId: string;
  readonly appId: string;
  readonly appName: string;
  readonly visibility: 'private' | 'public';
  readonly harness: AppHarnessKind;
  readonly prompt: string;
  readonly configuration?: Exclude<ExecutionConfiguration, { mode: 'off' }>;
  readonly memoryMiB?: number;
  readonly cpuMillis?: number;
  readonly conversationContext?: string;
  readonly initialBundle?: Uint8Array;
  readonly bundleReadUrl?: string;
  readonly bundleWriteUrl?: string;
  readonly workspaceMcpUrl?: string;
  readonly workspaceMcpToken?: string;
  readonly harnessToken?: string;
  readonly harnessHosts?: readonly string[];
  readonly piRoute?: PiRoute | undefined;
  readonly model?: string;
  readonly timeoutMs?: number;
  readonly cleanupTimeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly onActivity?: (event: AppActivityEvent) => void;
  readonly meter: CodingMeter | null;
};

export type AppHarnessTurnResult = {
  readonly status: 'completed' | 'failed' | 'timed-out' | 'cancelled';
  readonly harness: AppHarnessKind;
  readonly summary: string;
  readonly changedFiles: readonly string[];
  readonly commitSha: string | null;
  readonly buildPassed: boolean;
  readonly usage: AppHarnessUsage;
  readonly bundle?: Uint8Array;
  readonly error?: string;
};

export function buildAppAgentsMd(input: {
  readonly appName: string;
  readonly visibility: 'private' | 'public';
}): string {
  const apiSection =
    input.visibility === 'private'
      ? [
          '## TulipFarm Private App API',
          '- Call workspace capabilities on the same origin under `/_tulipfarm/v1/*`:',
          '  - `GET /_tulipfarm/v1/me` — current viewer identity and app role',
          '  - `/tables` — list tables; read, add, change and delete rows',
          '  - `/files` — list, download and upload files',
          '  - `/workflows` — list workflows, start one and follow its runs',
          '  - `/agents` — list agents, give one a task and read its reply',
          '- Use only the endpoints and request bodies listed in section 3 of `.agents/skills/app-authoring/references/platform-and-recipes.md`. Any other path is refused.',
          '- Send a new `Idempotency-Key` header with every write, and reuse it only to retry that same write.',
          '- Never store secrets or admin tokens in client code. All requests run as the signed-in viewer.',
        ].join('\n')
      : [
          '## TulipFarm Public App API',
          '- Public apps serve static or server-rendered content and read only explicitly approved data views.',
          '- Never embed workspace credentials or private member data in public bundles.',
          '',
          '## TulipFarm Footer Credit',
          '- Include a subtle, harmonizing footer credit link inside `<footer>` pointing to `https://tulipfarm.ai` (for example `Built with TulipFarm` with `target="_blank" rel="noopener noreferrer"`), visible on both desktop and mobile with accessible contrast, unless the user explicitly asks to remove it.',
        ].join('\n');

  return [
    `# ${input.appName}`,
    '',
    `Visibility: ${input.visibility}`,
    '',
    '## Stack & UI Rules',
    '- Read and follow `.agents/skills/app-authoring/SKILL.md` for visual direction, layout, responsiveness, accessibility, and copy.',
    '- Vite + React 19 + TypeScript + Tailwind CSS 4 + `@tulipfarm/sprout` + `@tulipfarm/icons`.',
    '- Never use native HTML `<select>` elements; use Sprout `Select`.',
    '- Never use emojis in UI; use icons from `@tulipfarm/icons`.',
    '- Design mobile-first across mobile (`375px`), tablet (`768px`), and desktop (`1280px+`) with no horizontal overflow, `>= 44×44px` touch targets, visible keyboard focus, WCAG AA contrast, and `prefers-reduced-motion` support.',
    '- Keep UI clean, distinct to the subject matter (avoid generic SaaS card templates), and searchable for large datasets.',
    '',
    apiSection,
    '',
    '## Verification Gate',
    '- Before finishing, run `npm run typecheck && npm run build` and fix all errors.',
    '- Do not leave broken TypeScript or failing Vite builds.',
    '',
  ].join('\n');
}

export function starterTemplateFiles(input: {
  readonly appName: string;
  readonly visibility: 'private' | 'public';
}): Readonly<Record<string, string>> {
  const normalizedTitle = input.appName.replace(/[\r\n]+/g, ' ').trim();
  const htmlTitle = escapeHtmlAttribute(normalizedTitle);
  const jsxTitle = JSON.stringify(normalizedTitle);
  return {
    'package.json': JSON.stringify(
      {
        name: 'tulipfarm-app',
        private: true,
        version: '0.1.0',
        type: 'module',
        scripts: {
          dev: 'vite',
          typecheck: 'tsc --noEmit',
          build: 'vite build',
        },
        dependencies: {
          react: '^19.1.0',
          'react-dom': '^19.1.0',
          '@tulipfarm/sprout': 'latest',
          '@tulipfarm/icons': 'latest',
        },
        devDependencies: {
          '@types/react': '^19.1.0',
          '@types/react-dom': '^19.1.0',
          '@vitejs/plugin-react': '^4.3.4',
          tailwindcss: '^4.0.0',
          '@tailwindcss/vite': '^4.0.0',
          typescript: '^5.8.0',
          vite: '^6.2.0',
        },
      },
      null,
      2,
    ),
    'tsconfig.json': JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          jsx: 'react-jsx',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src'],
      },
      null,
      2,
    ),
    'vite.config.ts': [
      "import { defineConfig } from 'vite';",
      "import react from '@vitejs/plugin-react';",
      "import tailwindcss from '@tailwindcss/vite';",
      '',
      'export default defineConfig({',
      '  plugins: [react(), tailwindcss()],',
      '});',
      '',
    ].join('\n'),
    'index.html': [
      '<!doctype html>',
      '<html lang="en">',
      '  <head>',
      '    <meta charset="UTF-8" />',
      '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
      `    <title>${htmlTitle}</title>`,
      ...(input.visibility === 'public'
        ? [
            `    <meta name="description" content="${htmlTitle}" />`,
            `    <meta property="og:title" content="${htmlTitle}" />`,
            `    <meta property="og:description" content="${htmlTitle}" />`,
            '    <meta property="og:type" content="website" />',
            '    <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 32 32%27%3E%3Crect width=%2732%27 height=%2732%27 rx=%278%27 fill=%27%23171717%27/%3E%3C/svg%3E" />',
          ]
        : []),
      '  </head>',
      '  <body>',
      '    <div id="root"></div>',
      '    <script type="module" src="/src/main.tsx"></script>',
      '  </body>',
      '</html>',
      '',
    ].join('\n'),
    'src/index.css': '@import "tailwindcss";\n',
    'src/main.tsx': [
      "import { StrictMode } from 'react';",
      "import { createRoot } from 'react-dom/client';",
      "import './index.css';",
      "import { App } from './App.tsx';",
      '',
      "createRoot(document.getElementById('root')!).render(",
      '  <StrictMode>',
      '    <App />',
      '  </StrictMode>,',
      ');',
      '',
    ].join('\n'),
    'src/App.tsx':
      input.visibility === 'public'
        ? [
            'export function App() {',
            '  return (',
            '    <div className="flex min-h-screen flex-col bg-white text-neutral-900">',
            '      <main className="mx-auto w-full max-w-5xl flex-1 px-6 py-10">',
            `        <h1 className="text-2xl font-semibold">{${jsxTitle}}</h1>`,
            '      </main>',
            '      <footer className="border-t border-neutral-200 px-6 py-4 text-sm text-neutral-600">',
            '        <div className="mx-auto flex w-full max-w-5xl items-center justify-between">',
            '          <a',
            '            href="https://tulipfarm.ai"',
            '            target="_blank"',
            '            rel="noopener noreferrer"',
            '            className="hover:text-neutral-900 underline-offset-4 hover:underline"',
            '          >',
            '            Built with TulipFarm',
            '          </a>',
            '        </div>',
            '      </footer>',
            '    </div>',
            '  );',
            '}',
            '',
          ].join('\n')
        : [
            'export function App() {',
            '  return (',
            '    <main className="min-h-screen bg-white p-8 text-neutral-900">',
            `      <h1 className="text-2xl font-semibold">{${jsxTitle}}</h1>`,
            '    </main>',
            '  );',
            '}',
            '',
          ].join('\n'),
    'AGENTS.md': buildAppAgentsMd(input),
    ...loadAppAuthoringSkillFiles(),
  };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function harnessInvocation(harness: AppHarnessKind, model?: string): string {
  const modelFlag = model ? ` --model ${shellQuote(model)}` : '';
  switch (harness) {
    case 'claude-code':
      return `printf %s "$APP_PROMPT" | IS_SANDBOX=1 claude -p${modelFlag} --output-format stream-json --verbose --dangerously-skip-permissions`;
    case 'codex':
      return `codex exec${modelFlag} --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check -- "$APP_PROMPT" </dev/null`;
    case 'copilot':
      return `copilot${modelFlag} --prompt="$APP_PROMPT" --output-format json --silent --allow-all </dev/null`;
    case 'pi':
      return `printf %s "$APP_PROMPT" | PI_OFFLINE=1 pi --mode json -p${modelFlag} | node -e ${shellQuote(piStreamMeter)}`;
  }
}

export function buildAppHarnessScript(input: {
  readonly harness: AppHarnessKind;
  readonly model?: string;
  readonly copilotPrefix?: string;
  readonly piRoute?: PiRoute | undefined;
  readonly hasBundleRead: boolean;
  readonly hasBundleWrite: boolean;
  readonly hasWorkspaceMcp: boolean;
}): string {
  const lines = [
    'set -euo pipefail',
    'RUN_ROOT="$(pwd)"',
    'WORKDIR="/workspace/app"',
    'mkdir -p "$WORKDIR"',
    'cd "$WORKDIR"',
    'if [ ! -d .git ]; then',
    '  git init -b main >/dev/null',
    '  git config user.name "TulipFarm App Builder"',
    '  git config user.email "apps@tulipfarm.ai"',
    'fi',
    'if [ -f "$RUN_ROOT/.tulipfarm/in.bundle" ]; then',
    '  git fetch --quiet "$RUN_ROOT/.tulipfarm/in.bundle" refs/heads/main:refs/remotes/in/main',
    '  git reset --hard --quiet refs/remotes/in/main',
    'fi',
  ];
  if (input.harness === 'pi' && input.piRoute)
    lines.push('export PI_CODING_AGENT_DIR="$RUN_ROOT/.tulipfarm/pi"', piModelsCommand(input.piRoute));
  if (input.hasBundleRead) {
    lines.push(
      'if [ -n "${APP_BUNDLE_READ_URL:-}" ] && curl -fsSL "$APP_BUNDLE_READ_URL" -o /tmp/app.bundle 2>/dev/null; then',
      '  git fetch --quiet /tmp/app.bundle refs/heads/main:refs/remotes/in/main',
      '  git reset --hard --quiet refs/remotes/in/main',
      '  rm -f /tmp/app.bundle',
      'fi',
    );
  }
  lines.push(
    'if [ ! -f package.json ]; then',
    '  node -e \'const fs=require("node:fs"),p=require("node:path");const files=JSON.parse(process.argv[1]);for(const [k,v] of Object.entries(files)){fs.mkdirSync(p.dirname(k),{recursive:true});fs.writeFileSync(k,v);}\' "$APP_STARTER_JSON"',
    '  git add -A && git commit -m "chore: bootstrap starter template" >/dev/null 2>&1 || true',
    'fi',
  );
  if (input.hasWorkspaceMcp) {
    lines.push(
      'node -e \'const fs=require("node:fs");fs.writeFileSync(".mcp.json",JSON.stringify({mcpServers:{tulipfarm:{type:"http",url:process.argv[1],headers:{Authorization:"Bearer "+process.argv[2]}}}},null,2));\' "$WORKSPACE_MCP_URL" "$WORKSPACE_MCP_TOKEN"',
    );
  }
  const prefixLine =
    input.harness === 'copilot' && input.copilotPrefix ? copilotPrefixCommand(input.copilotPrefix) : null;
  const prefixToken = prefixLine ? [prefixLine] : [];
  lines.push(
    'BEFORE_SHA="$(git rev-parse HEAD 2>/dev/null || echo "")"',
    'HARNESS_EXIT=0',
    ...prefixToken,
    `${harnessInvocation(input.harness, input.model)} || HARNESS_EXIT=$?`,
    'rm -f .mcp.json',
    'BUILD_OK=1',
    'rm -f /tmp/typecheck.log /tmp/build.log "$RUN_ROOT/.tulipfarm/out.bundle"',
    'if [ -f package.json ] && [ -d node_modules ]; then',
    '  npm run typecheck >/tmp/typecheck.log 2>&1 || BUILD_OK=0',
    '  if [ "$BUILD_OK" = "1" ]; then npm run build >/tmp/build.log 2>&1 || BUILD_OK=0; fi',
    'fi',
    'git add -A',
    'if ! git diff --cached --quiet; then',
    '  git commit -m "feat: app harness turn" >/dev/null 2>&1 || true',
    'fi',
    'AFTER_SHA="$(git rev-parse HEAD 2>/dev/null || echo "")"',
    'CHANGED="$(if [ -n "$BEFORE_SHA" ] && [ -n "$AFTER_SHA" ] && [ "$BEFORE_SHA" != "$AFTER_SHA" ]; then git diff --name-only "$BEFORE_SHA" "$AFTER_SHA"; fi)"',
    'if [ -n "$AFTER_SHA" ]; then',
    '  mkdir -p "$RUN_ROOT/.tulipfarm"',
    '  git bundle create "$RUN_ROOT/.tulipfarm/out.bundle" main >/dev/null 2>&1 || true',
    'fi',
  );
  if (input.hasBundleWrite) {
    lines.push(
      'if [ -n "${APP_BUNDLE_WRITE_URL:-}" ] && [ -n "$AFTER_SHA" ]; then',
      '  git bundle create /tmp/out.bundle main >/dev/null 2>&1',
      '  curl -fsSL -X PUT --data-binary @/tmp/out.bundle "$APP_BUNDLE_WRITE_URL" >/dev/null',
      '  rm -f /tmp/out.bundle',
      'fi',
    );
  }
  lines.push(
    `node -e 'const fs=require("node:fs");const read=f=>{try{return fs.readFileSync(f)}catch{return null}};const bundle=read(process.argv[5]);const out={exitCode:Number(process.argv[1]||0),buildPassed:process.argv[2]==="1",commitSha:process.argv[3]||null,changedFiles:(process.argv[4]||"").split("\\n").filter(Boolean),log:process.argv[2]==="1"?"":String(read("/tmp/build.log")??read("/tmp/typecheck.log")??"").slice(-${ERROR_OUTPUT_CHARS}),bundle:bundle&&{size:bundle.length,sha256:require("node:crypto").createHash("sha256").update(bundle).digest("hex")}};process.stdout.write(${JSON.stringify(APP_HARNESS_RESULT_MARKER)}+JSON.stringify(out)+"\\n");' "$HARNESS_EXIT" "$BUILD_OK" "$AFTER_SHA" "$CHANGED" "$RUN_ROOT/.tulipfarm/out.bundle"`,
  );
  return lines.join('\n');
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function parsePiUsageEvent(record: Record<string, unknown>): AppHarnessUsage | null {
  const type = record.type;
  if (type !== 'message_end' && type !== 'compaction_end') return null;
  const source = type === 'message_end' ? record.message : record.result;
  const message = source && typeof source === 'object' ? (source as Record<string, unknown>) : null;
  const rawUsage =
    message?.usage && typeof message.usage === 'object' ? (message.usage as Record<string, unknown>) : null;
  if (!rawUsage) return null;
  const costObj =
    rawUsage.cost && typeof rawUsage.cost === 'object' ? (rawUsage.cost as Record<string, unknown>) : null;
  const inputTokens = asNumber(rawUsage.input ?? rawUsage.inputTokens);
  const outputTokens = asNumber(rawUsage.output ?? rawUsage.outputTokens);
  const cacheReadTokens = asNumber(rawUsage.cacheRead ?? rawUsage.cacheReadTokens);
  const cacheWriteTokens = asNumber(rawUsage.cacheWrite ?? rawUsage.cacheWriteTokens);
  const costUsd = asNumber(costObj?.total ?? rawUsage.costUsd);
  const model = typeof message?.model === 'string' ? message.model : undefined;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    costUsd,
    ...(model ? { model } : {}),
  };
}

export function piModelFailure(line: string): string | null | undefined {
  if (!line.includes('"message_end"')) return undefined;
  try {
    const { type, message } = JSON.parse(line);
    if (type !== 'message_end' || message?.role !== 'assistant') return undefined;
    return message.stopReason === 'error' ? String(message.errorMessage || 'The model request failed.') : null;
  } catch {
    return undefined;
  }
}

export function parseHarnessEventLine(harness: AppHarnessKind, line: string): AppActivityEvent | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith(APP_HARNESS_RESULT_MARKER) || trimmed.startsWith(codingUsageMarker)) return null;
  if (!trimmed.startsWith('{')) {
    return { kind: 'text', text: trimmed };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return { kind: 'text', text: trimmed };
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (harness === 'pi') {
    const usage = parsePiUsageEvent(record);
    if (usage) return { kind: 'usage', usage };
    if (record.type === 'tool_execution_start' && typeof record.toolName === 'string') {
      return { kind: 'tool_start', tool: record.toolName };
    }
    if (record.type === 'tool_execution_end' && typeof record.toolName === 'string') {
      return { kind: 'tool_end', tool: record.toolName, ok: record.isError !== true };
    }
    if (record.type === 'message_update') {
      const event = record.assistantMessageEvent as Record<string, unknown> | undefined;
      if (event?.type === 'text_delta' && typeof event.delta === 'string') {
        return { kind: 'text', text: event.delta };
      }
      if (event?.type === 'thinking_delta' && typeof event.delta === 'string') {
        return { kind: 'thinking', text: event.delta };
      }
    }
  }
  if (record.type === 'tool_use' && typeof record.name === 'string') {
    return { kind: 'tool_start', tool: record.name };
  }
  if (record.type === 'tool_result' && typeof record.name === 'string') {
    return { kind: 'tool_end', tool: record.name, ok: record.is_error !== true };
  }
  if (record.type === 'assistant.message') {
    const data = record.data as Record<string, unknown> | undefined;
    if (typeof data?.content === 'string' && data.content.trim()) {
      return { kind: 'text', text: data.content };
    }
  }
  if (typeof record.result === 'string' && record.result.length > 0) {
    return { kind: 'text', text: record.result };
  }
  if (typeof record.text === 'string' && record.text.length > 0) {
    return { kind: 'text', text: record.text };
  }
  return null;
}

export function addUsage(total: AppHarnessUsage, delta: AppHarnessUsage): AppHarnessUsage {
  const model = delta.model ?? total.model;
  return {
    inputTokens: total.inputTokens + delta.inputTokens,
    outputTokens: total.outputTokens + delta.outputTokens,
    cacheReadTokens: total.cacheReadTokens + delta.cacheReadTokens,
    cacheWriteTokens: total.cacheWriteTokens + delta.cacheWriteTokens,
    costUsd: total.costUsd + delta.costUsd,
    ...(model ? { model } : {}),
  };
}

function hostOfUrl(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

export async function runAppHarnessTurn(
  executionBackend: ExecutionBackend,
  input: AppHarnessTurnInput,
): Promise<AppHarnessTurnResult> {
  const backend = meteredBackend(executionBackend, input.meter);
  const timeoutMs = input.timeoutMs ?? APP_TURN_TIMEOUT_MS;
  const starter = starterTemplateFiles({ appName: input.appName, visibility: input.visibility });
  const copilotPrefix = input.harness === 'copilot' && input.harnessToken ? copilotTokenPrefix(input.harnessToken) : '';
  const script = buildAppHarnessScript({
    harness: input.harness,
    ...(input.piRoute
      ? { model: piModelArgument(input.piRoute), piRoute: input.piRoute }
      : input.model
        ? { model: resolveCodingModel(input.harness, input.model) }
        : {}),
    ...(copilotPrefix ? { copilotPrefix } : {}),
    hasBundleRead: Boolean(input.bundleReadUrl),
    hasBundleWrite: Boolean(input.bundleWriteUrl),
    hasWorkspaceMcp: Boolean(input.workspaceMcpUrl && input.workspaceMcpToken),
  });
  const fullPrompt = input.conversationContext
    ? `${input.conversationContext}\n\n---\n\n${input.prompt}`
    : input.prompt;
  const secrets: ExecutionSecret[] = [];
  if (input.harnessToken) {
    secrets.push(
      codingPlanSecret(input.harness, input.harnessToken, {
        name: 'harness',
        piRoute: input.piRoute,
        ...(input.harnessHosts?.length ? { hosts: input.harnessHosts } : {}),
      }),
    );
  }
  if (input.workspaceMcpToken && input.workspaceMcpUrl) {
    const mcpHost = hostOfUrl(input.workspaceMcpUrl);
    if (mcpHost) {
      secrets.push({
        name: 'workspacemcp',
        value: input.workspaceMcpToken,
        env: 'WORKSPACE_MCP_TOKEN',
        hosts: [mcpHost],
      });
    }
  }
  const envExports = [
    `export APP_PROMPT=${shellQuote(fullPrompt)}`,
    `export APP_STARTER_JSON=${shellQuote(JSON.stringify(starter))}`,
    ...(input.bundleReadUrl ? [`export APP_BUNDLE_READ_URL=${shellQuote(input.bundleReadUrl)}`] : []),
    ...(input.bundleWriteUrl ? [`export APP_BUNDLE_WRITE_URL=${shellQuote(input.bundleWriteUrl)}`] : []),
    ...(input.workspaceMcpUrl ? [`export WORKSPACE_MCP_URL=${shellQuote(input.workspaceMcpUrl)}`] : []),
  ].join('\n');

  const allocation = {
    areaId: input.appId,
    allocationId: randomUUID(),
    generation: 1,
  };
  const job: ExecutionJob = {
    ...allocation,
    jobId: randomUUID(),
  };
  const deadline = new Date(Date.now() + timeoutMs).toISOString();
  const baseProfile = input.configuration
    ? resolveExecutionProfileForMemory(input.configuration, { memoryMiB: input.memoryMiB, cpuMillis: input.cpuMillis })
    : (backend.descriptor.profiles[0] ?? { id: 'default', resources: { kind: 'shared' as const } });
  const profile = { ...baseProfile, template: input.harness };
  const controller = new AbortController();
  const op = { signal: controller.signal };
  const aborted = new Promise<never>((_, reject) => {
    controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
  });
  aborted.catch(() => undefined);
  const bounded = async <T>(work: () => Promise<T>) => {
    controller.signal.throwIfAborted();
    const value = await Promise.race([work(), aborted]);
    controller.signal.throwIfAborted();
    return value;
  };
  const boundedStream = async function* <T>(source: AsyncIterable<T>) {
    const items = source[Symbol.asyncIterator]();
    let done = false;
    try {
      while (true) {
        const next = await bounded(() => items.next());
        if (next.done) {
          done = true;
          return;
        }
        yield next.value;
      }
    } finally {
      if (!done) void items.return?.().catch(() => undefined);
    }
  };
  let stage: 'prepare' | 'upload' | 'start' | 'run' | 'download' | 'check' = 'prepare';
  const report = (outcome: 'error' | 'failed' | 'timeout', attributes: Parameters<typeof log>[3] = {}) =>
    log('warn', 'activity', 'call_failed', {
      operation: 'app.harness',
      outcome,
      'harness.name': input.harness,
      'harness.stage': stage,
      ...attributes,
    });
  if (backend.descriptor.templates && !backend.descriptor.templates.includes(input.harness)) {
    const error = `${appHarnessLabels[input.harness]} is not available in this deployment's coding sandboxes (missing template "${input.harness}").`;
    report('failed');
    return {
      status: 'failed',
      harness: input.harness,
      summary: error,
      changedFiles: [],
      commitSha: null,
      buildPassed: false,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
      error,
    };
  }

  if (input.meter && !(await input.meter.admit()))
    return {
      status: 'failed',
      harness: input.harness,
      summary: codingCreditsExhaustedMessage,
      changedFiles: [],
      commitSha: null,
      buildPassed: false,
      usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0 },
      error: codingCreditsExhaustedMessage,
    };

  let totalUsage: AppHarnessUsage = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
  };
  const textFragments: string[] = [];
  type MarkerPayload = {
    exitCode: number;
    buildPassed: boolean;
    commitSha: string | null;
    changedFiles: string[];
    log?: string;
    bundle?: { size: number; sha256: string } | null;
  };
  let markerPayload: MarkerPayload | null = null;
  let lineBuffer = '';
  let outputTail = '';
  let piFailure: string | null = null;
  const processLine = async (line: string) => {
    if (line.startsWith(APP_HARNESS_RESULT_MARKER)) {
      try {
        markerPayload = JSON.parse(line.slice(APP_HARNESS_RESULT_MARKER.length)) as MarkerPayload;
      } catch {
        markerPayload = null;
      }
      return;
    }
    if (line.startsWith(codingUsageMarker)) return;
    if (!line.trimStart().startsWith('{')) outputTail = `${outputTail}\n${line}`.slice(-ERROR_OUTPUT_CHARS * 2);
    if (input.harness === 'pi') {
      const failure = piModelFailure(line);
      if (failure !== undefined) piFailure = failure;
    }
    const event = parseHarnessEventLine(input.harness, line);
    if (!event) return;
    if (event.kind === 'usage') {
      totalUsage = addUsage(totalUsage, event.usage);
    } else if (event.kind === 'text') {
      textFragments.push(event.text);
    }
    input.onActivity?.(event);
  };

  let cancelled = false;
  let timedOut = false;
  let outputBundle: Uint8Array | undefined;
  let preparing: Promise<unknown> | null = null;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => {
    if (timedOut) return;
    cancelled = true;
    controller.abort();
  };
  input.signal?.addEventListener('abort', onAbort, { once: true });
  if (input.signal?.aborted) onAbort();
  try {
    await observeChatDetail('sandbox-prepare', () =>
      bounded(
        () =>
          (preparing = backend
            .prepare(
              {
                ...allocation,
                profile,
                baseRevision: input.configuration?.policy.baseRevision ?? '0'.repeat(64),
                policyRevision: input.configuration?.policyRevision ?? '0'.repeat(64),
                deadline,
                ...(secrets.length > 0 ? { secrets } : {}),
                workspaceId: input.workspaceId,
                idleSeconds: 300,
              },
              op,
            )
            .finally(() => {
              preparing = null;
            })),
      ),
    );
    if (input.initialBundle && input.initialBundle.byteLength > 0) {
      stage = 'upload';
      const initial = input.initialBundle;
      await observeChatDetail('sandbox-inputs', () =>
        bounded(() =>
          backend.writeFile(
            {
              ...allocation,
              file: {
                path: '.tulipfarm/in.bundle',
                size: initial.byteLength,
                sha256: createHash('sha256').update(initial).digest('hex'),
                executable: false,
              },
              bytes: (async function* () {
                yield initial;
              })(),
            },
            op,
          ),
        ),
      );
    }
    stage = 'start';
    await observeChatDetail('sandbox-start', () =>
      bounded(() =>
        backend.startJob(
          {
            ...job,
            command: { program: 'bash', args: ['-lc', `${envExports}\n${script}`] },
            deadline,
          },
          op,
        ),
      ),
    );
    stage = 'run';
    await observeChatDetail('sandbox-run', async () => {
      let after = 0;
      while (true) {
        let sawEnd = false;
        for await (const chunk of boundedStream(backend.readOutput({ ...job, after, maximumBytes: 1024 * 1024 }, op))) {
          after = Math.max(after, chunk.sequence);
          if (chunk.kind === 'end') {
            sawEnd = true;
            continue;
          }
          if (chunk.kind !== 'chunk') continue;
          lineBuffer += Buffer.from(chunk.data, 'base64').toString('utf8');
          const parts = lineBuffer.split(/\r?\n/);
          lineBuffer = parts.pop() ?? '';
          for (const part of parts) {
            await bounded(() => processLine(part));
          }
        }
        if (sawEnd) break;
        const current = await bounded(() => backend.inspectJob(job, op));
        if (current.state !== 'running') break;
        await new Promise(resolve => setTimeout(resolve, 150));
      }
      if (lineBuffer.trim()) {
        await bounded(() => processLine(lineBuffer));
      }
    });
    const produced = markerPayload as MarkerPayload | null;
    if (produced?.commitSha && produced.bundle) {
      stage = 'download';
      const file = { path: '.tulipfarm/out.bundle', ...produced.bundle, executable: false };
      const chunks: Uint8Array[] = [];
      await observeChatDetail('sandbox-outputs', async () => {
        for await (const bytes of boundedStream(backend.readFile({ ...allocation, file }, op))) chunks.push(bytes);
      });
      outputBundle = Buffer.concat(chunks);
    }
  } catch (error) {
    if (!cancelled && !timedOut) {
      report('error', errorAttributes(error));
      throw error;
    }
  } finally {
    clearTimeout(timer);
    input.signal?.removeEventListener('abort', onAbort);
    const destroy = async () => {
      const signal = AbortSignal.timeout(input.cleanupTimeoutMs ?? CLEANUP_TIMEOUT_MS);
      const expired = new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      await Promise.race([backend.destroy(allocation, { signal }).catch(() => undefined), expired]);
    };
    const late = preparing as Promise<unknown> | null;
    await observeChatDetail('sandbox-destroy', destroy);
    if (late) void late.then(destroy, destroy);
  }

  const finalPayload = markerPayload as MarkerPayload | null;
  const summary = textFragments.join('').trim() || 'App turn finished.';
  if (cancelled) {
    return {
      status: 'cancelled',
      harness: input.harness,
      summary,
      changedFiles: finalPayload?.changedFiles ?? [],
      commitSha: finalPayload?.commitSha ?? null,
      buildPassed: false,
      usage: totalUsage,
    };
  }
  if (timedOut) {
    report('timeout');
    return {
      status: 'timed-out',
      harness: input.harness,
      summary,
      changedFiles: finalPayload?.changedFiles ?? [],
      commitSha: finalPayload?.commitSha ?? null,
      buildPassed: false,
      usage: totalUsage,
      error: `The app took too long to build. ${appHarnessLabels[input.harness]} did not finish within the time limit.`,
    };
  }
  const modelFailure = piFailure as string | null;
  const ok = Boolean(finalPayload && finalPayload.exitCode === 0 && finalPayload.buildPassed && modelFailure === null);
  const redact = (text: string) =>
    [input.harnessToken, input.workspaceMcpToken, input.bundleReadUrl, input.bundleWriteUrl]
      .filter((secret): secret is string => Boolean(secret))
      .reduce((clean, secret) => clean.replaceAll(secret, '[redacted]'), text)
      .trim()
      .slice(-ERROR_OUTPUT_CHARS);
  const reason = !finalPayload
    ? 'The coding sandbox stopped before the app turn finished.'
    : finalPayload.exitCode !== 0
      ? `${appHarnessLabels[input.harness]} exited with code ${finalPayload.exitCode}.`
      : modelFailure !== null
        ? `${appHarnessLabels[input.harness]} could not use its model.`
        : 'The app did not pass its type check or build.';
  const detail = redact(modelFailure || finalPayload?.log || outputTail);
  if (!ok) {
    stage = finalPayload?.exitCode === 0 ? 'check' : 'run';
    report('failed', finalPayload ? { 'harness.exit_code': finalPayload.exitCode } : {});
  }
  return {
    status: ok ? 'completed' : 'failed',
    harness: input.harness,
    summary,
    changedFiles: finalPayload?.changedFiles ?? [],
    commitSha: finalPayload?.commitSha ?? null,
    buildPassed: Boolean(finalPayload?.buildPassed),
    usage: totalUsage,
    ...(outputBundle ? { bundle: outputBundle } : {}),
    ...(ok ? {} : { error: detail ? `${reason}\n${detail}` : reason }),
  };
}
