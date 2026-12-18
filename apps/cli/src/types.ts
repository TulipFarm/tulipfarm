export type CliMode = 'local' | 'team';

export type ApiKeyProviderId = 'anthropic' | 'openai' | 'google' | 'xai';

export interface DetectedApiKey {
  readonly provider: ApiKeyProviderId;
  readonly label: string;
  readonly envVar: string;
  readonly value: string;
  readonly masked: string;
}

export interface DetectedCopilot {
  readonly available: boolean;
  readonly account?: string | undefined;
}

export interface DetectedLocalServer {
  readonly kind: 'ollama' | 'lmstudio';
  readonly label: string;
  readonly port: number;
  readonly endpointHost: string;
  readonly models: readonly string[];
}

export interface DiscoveryReport {
  readonly apiKeys: readonly DetectedApiKey[];
  readonly copilot: DetectedCopilot;
  readonly codexHint: boolean;
  readonly localServers: readonly DetectedLocalServer[];
}

export interface LauncherConfig {
  readonly version: 1;
  readonly mode: CliMode;
  readonly port: number;
  readonly domain?: string | undefined;
  readonly profiles: readonly string[];
  readonly buildFromSource?: boolean | undefined;
  readonly repoRoot?: string | undefined;
  readonly configuredProviders: readonly string[];
}

export interface ExecResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type ExecFn = (
  command: string,
  args: readonly string[],
  options?: { readonly cwd?: string; readonly stdio?: 'pipe' | 'inherit'; readonly env?: NodeJS.ProcessEnv },
) => Promise<ExecResult>;

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface PromptApi {
  confirm(question: string, defaultYes?: boolean): Promise<boolean>;
  input(question: string, defaultValue?: string): Promise<string>;
  secret(question: string): Promise<string>;
}

export interface CliRuntime {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly cwd: string;
  readonly exec: ExecFn;
  readonly fetch: FetchFn;
  readonly prompt: PromptApi;
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
  readonly isTTY: boolean;
  readonly findAvailablePort?: ((preferredPort: number) => Promise<number>) | undefined;
}

export interface CommandFlags {
  readonly noOpen: boolean;
  readonly yes: boolean;
  readonly port?: number | undefined;
  readonly profiles: readonly string[];
  readonly buildFromSource: boolean;
  readonly reconfigure: boolean;
  readonly confirm: boolean;
  readonly domain?: string | undefined;
  readonly service?: string | undefined;
}
