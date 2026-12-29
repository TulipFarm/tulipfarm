import type { ExecutionBackend } from '@tulipfarm/execution-contract';

export type ExtensionApp = 'api' | 'worker' | 'storage-worker' | 'database' | 'gateway';

export type ExtensionContext = {
  readonly app: ExtensionApp;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly service?: string | undefined;
};

export type CreditTransaction = {
  readonly client: { query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }> };
  readonly schema: string;
  readonly workspaceId?: string;
  readonly userId?: string;
};

export type CreditActivity =
  | 'chat'
  | 'agent'
  | 'other'
  | 'table-search'
  | 'knowledge-ingestion'
  | 'knowledge-query'
  | 'knowledge-reindex'
  | 'app-build'
  | 'app-hosting'
  | 'storage'
  | 'compute';

export type CreditEntry = {
  readonly id: string;
  readonly activity: CreditActivity;
};

export type CreditGate = {
  available(tx: CreditTransaction, options?: { readonly lock?: boolean }): Promise<bigint | null>;
  debit(tx: CreditTransaction, units: bigint, entry: CreditEntry): Promise<void>;
  provision?(tx: CreditTransaction): Promise<void>;
  balance?(tx: CreditTransaction): Promise<CreditBalance | null>;
};

export type CreditBalance = {
  readonly available: bigint;
  readonly granted: bigint | null;
  readonly grace?: bigint | null;
};

export type CreditPricing = {
  readonly unitsPerPicoUsd: bigint;
  readonly planUnitsPerPicoUsd?: bigint;
  readonly computeUnitsPerPicoUsd?: bigint;
  readonly storageUnitsPerPicoUsd?: bigint;
  round(units: bigint): bigint;
};

export type CreditRates = {
  readonly models: bigint;
  readonly plan: bigint;
  readonly compute: bigint;
  readonly storage: bigint;
};

export type ResourcePricing = {
  readonly databasePicoUsdPerGibMonth: bigint;
  readonly objectPicoUsdPerGibMonth: bigint;
  readonly runPicoUsdPerHour: bigint;
  readonly browserPicoUsdPerHour?: bigint;
};

export type ResourceWindow = { readonly start: string; readonly end: string };

export type ResourceMeter = {
  readonly pricing: ResourcePricing;
  computeUsage?(
    window: ResourceWindow,
    signal: AbortSignal,
  ): AsyncIterable<{ readonly workspaceId: string; readonly units: bigint }>;
  releaseStorage?(signal: AbortSignal): AsyncIterable<{ readonly releaseId: string; readonly bytes: bigint }>;
};

export type UsageRecord = {
  readonly workspaceId: string;
  readonly flowId: string;
  readonly modelId: string;
  readonly agentId: string | null;
  readonly activity: CreditActivity;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly providerPicoUsd?: string;
  readonly at: Date;
};

export type UsageSink = {
  record(usage: UsageRecord): void | Promise<void>;
};

export type AnalyticsEvent = {
  readonly event: string;
  readonly distinctId: string;
  readonly properties?: Record<string, unknown>;
  readonly groups?: Record<string, string>;
};

export type AnalyticsGroup = {
  readonly type: string;
  readonly key: string;
  readonly properties: Readonly<Record<string, string | number | boolean | null>>;
};

export type AnalyticsPerson = {
  readonly distinctId: string;
  readonly properties: Readonly<Record<string, string | number | boolean | null>>;
};

export type ProductAnalytics = {
  capture(event: AnalyticsEvent): void;
  group?(group: AnalyticsGroup): void;
  person?(person: AnalyticsPerson): void;
  flush?(): Promise<void>;
  shutdown?(): Promise<void>;
};

export type ErrorReporter = {
  captureException(error: unknown, distinctId?: string): void;
  flush?(): Promise<void>;
  shutdown?(): Promise<void>;
};

export type FlagScope = 'user' | 'workspace' | 'global';

export type FlagUserContext = {
  readonly id: string;
  readonly email?: string;
  readonly emailDomain?: string;
};

export type FlagWorkspaceContext = {
  readonly id: string;
  readonly slug?: string;
  readonly name?: string;
  readonly createdAt?: string;
};

export type FlagSubject = {
  readonly scope: FlagScope;
  readonly distinctId: string;
  readonly user?: FlagUserContext;
  readonly workspace?: FlagWorkspaceContext;
};

export type FlagProvider = {
  isEnabled(flag: string, subject: FlagSubject): Promise<boolean | undefined>;
  evaluateMany?(flags: readonly string[], subject: FlagSubject): Promise<Readonly<Record<string, boolean | undefined>>>;
  shutdown?(): Promise<void>;
};

export type HookEvents = {
  'user.signed-up': { readonly userId: string; readonly email: string; readonly name: string };
  'workspace.created': {
    readonly workspaceId: string;
    readonly workspaceName: string;
    readonly userId: string;
    readonly userName?: string;
    readonly userEmail?: string;
  };
  'member.invited': {
    readonly workspaceId: string;
    readonly invitationId: string;
    readonly invitedByUserId: string;
    readonly replacesInvitationId: string | null;
  };
  'task.completed': { readonly workspaceId: string; readonly taskId: string; readonly outcome: 'completed' | 'failed' };
  'usage.recorded': {
    readonly workspaceId: string;
    readonly usageId: string;
    readonly flowId: string | null;
    readonly modelId: string;
    readonly activity: CreditActivity;
    readonly providerPicoUsd: string;
  };
  'chat.message-sent': {
    readonly workspaceId: string;
    readonly conversationId: string;
    readonly userId: string;
    readonly sequence: number;
    readonly prompt: string;
  };
};
export type HookEvent = keyof HookEvents;
export type HookSubscriber = { readonly [E in HookEvent]?: (payload: HookEvents[E]) => void | Promise<void> };

export type SocialPlatformApp = {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly accessTier: string;
  readonly generation: number;
  readonly redirectUri?: string;
};

export type SocialPlatformAppResolution =
  | { readonly kind: 'app'; readonly app: SocialPlatformApp }
  | { readonly kind: 'workspace-app-required' }
  | { readonly kind: 'unavailable' };

export type SocialPlatformApps = {
  resolve(
    platform: string,
    context: { readonly workspaceId: string },
  ): SocialPlatformAppResolution | Promise<SocialPlatformAppResolution>;
};

export type ReferralProgram = {
  readonly newUserCredits: number;
  readonly linkReward: number;
  readonly teammateReward: number;
  readonly rewardLimit: number;
  readonly promptAfterReplies: number;
};

export type ReferralReviewOutcome = {
  readonly recorded: boolean;
  readonly status: string | null;
};

export type ReferralReviewRequest =
  | { readonly kind: 'unsigned' }
  | { readonly kind: 'ignored' }
  | {
      readonly kind: 'decision';
      readonly referralId: string;
      readonly decision: 'approved' | 'declined';
      readonly reviewer: string;
      finish(outcome: ReferralReviewOutcome): Promise<void>;
    };

export type ReferralReviewer = {
  read(request: {
    readonly body: Uint8Array;
    readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  }): ReferralReviewRequest | Promise<ReferralReviewRequest>;
};

export type McpHostPackage = {
  readonly registry: 'npm' | 'pypi';
  readonly name: string;
  readonly version: string;
  readonly arguments?: readonly string[] | undefined;
};

export type McpHostPlacement =
  | { readonly kind: 'bearer' }
  | { readonly kind: 'basic' }
  | { readonly kind: 'header'; readonly name: string };

export type McpHostLaunch = {
  readonly workspaceId: string;
  readonly integrationId: string;
  readonly generation: number;
  readonly fingerprint: string;
  readonly package: McpHostPackage;
  readonly env: Readonly<Record<string, string>>;
  readonly protectedSecrets: ReadonlyArray<{
    readonly variable: string;
    readonly value: string;
    readonly hosts: readonly string[];
    readonly placement: McpHostPlacement;
  }>;
  readonly egress: readonly string[];
  readonly memoryMiB?: number | undefined;
  readonly cpuMillis?: number | undefined;
};

export type McpHost = {
  provision(input: McpHostLaunch, signal: AbortSignal): Promise<{ sandboxId: string }>;
  connect(
    input: { sandboxId: string },
    signal: AbortSignal,
  ): Promise<{ endpoint: string; headers: Record<string, string> }>;
  remove(
    input: { workspaceId: string; integrationId: string; sandboxId: string; generation: number },
    signal: AbortSignal,
  ): Promise<void>;
  list(
    signal: AbortSignal,
  ): AsyncIterable<{ workspaceId: string; integrationId: string; sandboxId: string; generation: number }>;
};

export type AppFile = {
  readonly path: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly contentType: string;
};

export type AppCommandRecipe = {
  readonly kind: 'command';
  readonly runtime: 'node26';
  readonly install?: string | undefined;
  readonly command: string;
  readonly output: string;
};

export type AppServerRecipe = {
  readonly kind: 'server';
  readonly runtime: 'node26';
  readonly install?: string | undefined;
  readonly command?: string | undefined;
  readonly serve: { readonly port: number; readonly start: string };
};

export type AppBuildInput = {
  readonly workspaceId: string;
  readonly appId: string;
  readonly buildId: string;
  readonly recipe: AppCommandRecipe;
  readonly source: () => AsyncIterable<Uint8Array>;
  readonly limits: { readonly seconds: number; readonly outputBytes: number; readonly outputFiles: number };
  readonly memoryMiB?: number | undefined;
  readonly cpuMillis?: number | undefined;
};

export type AppBuildResult =
  | {
      readonly ok: true;
      readonly output: () => AsyncIterable<Uint8Array>;
      readonly log: string;
      readonly units: bigint;
    }
  | {
      readonly ok: false;
      readonly code: 'build-failed' | 'build-timeout';
      readonly log: string;
      readonly units: bigint;
    };

export type AppServerBuildOutput = {
  readonly kind: 'server';
  readonly artifact: string;
  readonly port: number;
  readonly start: string;
};

export type AppServerBuildResult =
  | { readonly ok: true; readonly output: AppServerBuildOutput; readonly log: string; readonly units: bigint }
  | Extract<AppBuildResult, { ok: false }>;

export type AppBuilder = {
  readonly id: string;
  build(input: AppBuildInput, signal: AbortSignal): Promise<AppBuildResult>;
  buildServer?(
    input: Omit<AppBuildInput, 'recipe'> & { readonly recipe: AppServerRecipe },
    signal: AbortSignal,
  ): Promise<AppServerBuildResult>;
  discardServerArtifacts?(
    input: { readonly keep: ReadonlySet<string>; readonly before: string },
    signal: AbortSignal,
  ): Promise<{ readonly discarded: number }>;
};

export type AppEdgeStatus = 'active' | 'paused' | 'disabled';

export type AppRoute = {
  readonly name: string;
  readonly status: AppEdgeStatus;
  readonly version: number;
} & ({ readonly kind: 'static'; readonly releaseId: string | null } | { readonly kind: 'server' });

export type AppTraffic = {
  readonly name: string;
  readonly requests: number;
  readonly bytes: number;
  readonly units: bigint;
};

export type AppPublisher = {
  stage(
    input: {
      readonly releaseId: string;
      readonly files: readonly AppFile[];
      readonly read: (file: AppFile) => AsyncIterable<Uint8Array>;
    },
    signal: AbortSignal,
  ): Promise<void>;
  apply(route: AppRoute, signal: AbortSignal): Promise<{ readonly stored: AppRoute | null }>;
  remove(input: { readonly name: string; readonly version: number }, signal: AbortSignal): Promise<void>;
  discard(input: { readonly releaseId: string }, signal: AbortSignal): Promise<void>;
  list(signal: AbortSignal): AsyncIterable<AppRoute>;
  releases(signal: AbortSignal): AsyncIterable<{ readonly releaseId: string }>;
  usage(window: { readonly start: string; readonly end: string }, signal: AbortSignal): AsyncIterable<AppTraffic>;
};

export type AppServerSize = { readonly vcpu: number; readonly memMiB: number };

export type AppHost = {
  provision(
    input: {
      readonly appId: string;
      readonly size: AppServerSize;
      readonly output: AppServerBuildOutput;
    } & ({ readonly releaseId: string } | { readonly draftBuildId: string; readonly draftGeneration: number }),
    signal: AbortSignal,
  ): Promise<{ readonly hostRef: string }>;
  switch(
    input: {
      readonly appId: string;
      readonly hostRef: string;
      readonly drainS: number;
      readonly expectedGeneration?: number | undefined;
    },
    signal: AbortSignal,
  ): Promise<{ readonly generation: number }>;
  connect(
    input: { readonly appId: string },
    signal: AbortSignal,
  ): Promise<{ readonly url: string; readonly headers: Readonly<Record<string, string>> }>;
  connectHost?(
    input: { readonly appId: string; readonly hostRef: string },
    signal: AbortSignal,
  ): Promise<{ readonly url: string; readonly headers: Readonly<Record<string, string>> }>;
  remove(input: { readonly appId: string; readonly hostRef: string }, signal: AbortSignal): Promise<void>;
  list(signal: AbortSignal): AsyncIterable<{ readonly appId: string; readonly hostRef: string }>;
  usage?(window: { readonly start: string; readonly end: string }, signal: AbortSignal): AsyncIterable<AppCompute>;
};

export type AppCompute = { readonly appId: string; readonly units: bigint };

export type BrowserHostConnection = {
  readonly endpoint: string;
  readonly headers: Readonly<Record<string, string>>;
};

export type BrowserHost = {
  open(
    sessionId: string,
    options?: {
      readonly workspaceId?: string | undefined;
      readonly memoryMiB?: number | undefined;
      readonly cpuMillis?: number | undefined;
    },
    signal?: AbortSignal,
  ): Promise<BrowserHostConnection>;
  resolve(sessionId: string, signal?: AbortSignal): Promise<BrowserHostConnection | null>;
  close(sessionId: string, signal?: AbortSignal): Promise<void>;
};

export type ExtensionMigration = { readonly name: string; readonly sql: string };

export type ExtensionMigrations = {
  readonly schema: string;
  readonly migrations: readonly ExtensionMigration[];
};

export type ExtensionRegistrar = {
  executionBackend(backend: ExecutionBackend): void;
  creditGate(gate: CreditGate): void;
  creditPricing(pricing: CreditPricing): void;
  resourceMeter(meter: ResourceMeter): void;
  flagProvider(provider: FlagProvider): void;
  socialPlatformApps(resolver: SocialPlatformApps): void;
  referralProgram(program: ReferralProgram): void;
  referralReviewer(reviewer: ReferralReviewer): void;
  mcpHost(host: McpHost): void;
  browserHost(host: BrowserHost): void;
  appBuilder(builder: AppBuilder): void;
  appPublisher(publisher: AppPublisher): void;
  appHost(host: AppHost): void;
  usageSink(sink: UsageSink): void;
  analytics(analytics: ProductAnalytics): void;
  errorReporter(reporter: ErrorReporter): void;
  hooks(subscriber: HookSubscriber): void;
  migrations(migrations: ExtensionMigrations): void;
};

export type ServerExtension = {
  readonly name: string;
  register(registrar: ExtensionRegistrar, context: ExtensionContext): void | Promise<void>;
};
