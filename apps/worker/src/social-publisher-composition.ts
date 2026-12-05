import { requireDraftSources } from '@tulipfarm/agents/draft-sources';
import { requireAgentPermission } from '@tulipfarm/agents/saved-service';
import { socialPlatformApps } from '@tulipfarm/extensions';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { createBackgroundJob, log } from '@tulipfarm/observability';
import { createSocialAccounts, type SocialRuntime } from '@tulipfarm/social/accounts';
import type { SocialPlatformAdapter } from '@tulipfarm/social/adapter';
import { createSocialChannels } from '@tulipfarm/social/channels';
import type { Platform } from '@tulipfarm/social/contracts';
import { createPlatformApps, operatorPlatformApps } from '@tulipfarm/social/platform-apps';
import { createSocialPublisher, type MediaUrlSigner } from '@tulipfarm/social/publisher';
import { hasGrant } from '@tulipfarm/workflows/authorization';
import { workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';

export type SocialPublisherOptions = {
  runtime: SocialRuntime;
  discover(after: string | null): Promise<string[]>;
  adapters?: Partial<Record<Platform, SocialPlatformAdapter>>;
  mediaUrl?: MediaUrlSigner;
  env?: NodeJS.ProcessEnv;
  intervalMs?: number;
};

const pageSize = 10;
const refreshIntervalMs = 300_000;

function socialCallbackUrl(env: NodeJS.ProcessEnv) {
  const origin = env.BETTER_AUTH_URL ?? (env.NODE_ENV === 'production' ? undefined : 'http://localhost:3001');
  return origin ? new URL('/v1/social/oauth/callback', origin).href : null;
}

export function createSocialPublisherComposition(options: SocialPublisherOptions) {
  const env = options.env ?? process.env;
  const adapters = options.adapters ?? {};
  const callbackUrl = socialCallbackUrl(env);
  if (!callbackUrl) {
    log('error', 'lifecycle', 'integration_unconfigured', { provider: 'social', status: 'missing' });
    return null;
  }
  let services;
  try {
    const accounts = createSocialAccounts({
      runtime: options.runtime,
      keyring: integrationCredentialKeyring(env),
      platformApps: createPlatformApps({
        hosted: socialPlatformApps(),
        operator: operatorPlatformApps(env),
        callbackUrl,
      }),
      adapters,
    });
    const channels = createSocialChannels({
      runtime: options.runtime,
      accounts,
      adapters,
      agentPermission: (tx, sponsor, agentId) => requireAgentPermission(tx, sponsor, agentId, 'invoke'),
    });
    const publisher = createSocialPublisher({
      runtime: options.runtime,
      accounts,
      channels,
      adapters,
      requireSources: requireDraftSources,
      workflowGrant: (tx, membershipId, workflowId) => hasGrant(tx, membershipId, workflowId, 'invoke'),
      ...(options.mediaUrl ? { mediaUrl: options.mediaUrl } : {}),
    });
    services = { accounts, publisher };
  } catch {
    return null;
  }
  const { accounts, publisher } = services;
  const publishJob = createBackgroundJob('social-publisher', 60);
  const refreshJob = createBackgroundJob('social-refresh', 300);
  let running: Promise<void> | undefined;
  let refreshedAt = 0;
  let sweepCursor: string | null = null;
  let refreshCursor: string | null = null;

  async function everyWorkspace(each: (workspaceId: string) => Promise<unknown>, label: string) {
    const failures: unknown[] = [];
    let after: string | null = null;
    for (;;) {
      const page = await options.discover(after);
      for (const workspaceId of page) {
        try {
          await each(workspaceId);
        } catch (error) {
          if (!workspaceSchemaPending(error)) failures.push(error);
        }
      }
      if (page.length < pageSize) break;
      after = page.at(-1)!;
    }
    if (failures.length) throw new AggregateError(failures, `${label} incomplete`);
  }

  async function onePage(
    cursor: string | null,
    setCursor: (next: string | null) => void,
    each: (workspaceId: string) => Promise<unknown>,
    label: string,
  ) {
    const failures: unknown[] = [];
    const page = await options.discover(cursor);
    for (const workspaceId of page) {
      try {
        await each(workspaceId);
      } catch (error) {
        if (!workspaceSchemaPending(error)) failures.push(error);
      }
    }
    setCursor(page.length < pageSize ? null : page.at(-1)!);
    if (failures.length) throw new AggregateError(failures, `${label} incomplete`);
  }

  const sweepAll = () => everyWorkspace(workspaceId => publisher.sweep(workspaceId), 'Social publish sweep');
  const refreshAll = () => everyWorkspace(workspaceId => accounts.refreshDue(workspaceId), 'Social refresh sweep');
  const sweepPage = () =>
    onePage(
      sweepCursor,
      next => {
        sweepCursor = next;
      },
      workspaceId => publisher.sweep(workspaceId),
      'Social publish sweep',
    );
  const refreshPage = () =>
    onePage(
      refreshCursor,
      next => {
        refreshCursor = next;
      },
      workspaceId => accounts.refreshDue(workspaceId),
      'Social refresh sweep',
    );

  function tick(force = false) {
    if (running) return running;
    const refreshing = force || Date.now() - refreshedAt >= refreshIntervalMs;
    if (refreshing) refreshedAt = Date.now();
    running = (async () => {
      if (refreshing) await refreshJob.run(force ? refreshAll : refreshPage).catch(() => undefined);
      await publishJob.run(force ? sweepAll : sweepPage).catch(() => undefined);
    })().finally(() => {
      running = undefined;
    });
    return running;
  }
  const timer = setInterval(() => void tick(), options.intervalMs ?? 60_000);
  timer.unref();
  tick();
  return {
    async runOnce() {
      await running;
      await tick(true);
    },
    async close() {
      clearInterval(timer);
      await running;
      publishJob.close();
      refreshJob.close();
    },
  };
}
