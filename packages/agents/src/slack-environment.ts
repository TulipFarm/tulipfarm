import { slackConfigurationSchema, slackCredentialCipher, slackId } from '@tulipfarm/slack';
import { createSlackActions, type SlackActionsFactory } from './slack-actions.ts';
import { createSlackChannelAgents } from './slack-channels.ts';
import { slackOutboundEnabled } from './slack-outbound.ts';
import type { AgentSetupOptions } from './setup.ts';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { chatObjectStore } from '@tulipfarm/workspaces/chat-objects';
import { createFiles } from '@tulipfarm/files';

export function slackAgentSetupFromEnvironment(
  runtime: Pick<WorkspaceRuntime, 'transaction'>,
  env: NodeJS.ProcessEnv = process.env,
): AgentSetupOptions {
  if (!env.SLACK_CHANNEL_AGENTS_ENABLED || env.SLACK_CHANNEL_AGENTS_ENABLED === 'false') return {};
  if (env.SLACK_CHANNEL_AGENTS_ENABLED !== 'true' || env.SLACK_LINK_PROMPTS_ENABLED !== 'true')
    throw new Error('slack-channel-setup-configuration-invalid');
  const config = slackConfigurationSchema.parse(JSON.parse(env.SLACK_CONFIGURATION ?? ''));
  if (
    !config.memberLinking ||
    (env.SLACK_PUBLIC_DELIVERY_ENABLED && !['true', 'false'].includes(env.SLACK_PUBLIC_DELIVERY_ENABLED))
  )
    throw new Error('slack-channel-setup-configuration-invalid');
  const channels = createSlackChannelAgents({
    runtime,
    appId: config.appId,
    cipher: slackCredentialCipher(JSON.parse(env.SLACK_CREDENTIAL_KEYS ?? '')),
    model: null,
    publicDelivery: env.SLACK_PUBLIC_DELIVERY_ENABLED === 'true',
  });
  return { attachSlack: channels.attachSetup, inspectSlack: channels.inspectSetup };
}

export function slackActionSettings(env: NodeJS.ProcessEnv = process.env) {
  if (!env.SLACK_OUTBOUND_ENABLED || env.SLACK_OUTBOUND_ENABLED === 'false') return null;
  if (!slackOutboundEnabled(env)) throw new Error('slack-outbound-configuration-invalid');
  const config = slackConfigurationSchema.parse(JSON.parse(env.SLACK_CONFIGURATION ?? ''));
  if (!config.memberLinking) throw new Error('slack-outbound-configuration-invalid');
  return {
    appId: config.appId,
    outbound: true,
    cipher: slackCredentialCipher(JSON.parse(env.SLACK_CREDENTIAL_KEYS ?? '')),
  };
}

export function slackMessageSettings(env: NodeJS.ProcessEnv = process.env) {
  const teams = (env.SLACK_PREPARED_REPLIES_TEAMS ?? '').split(',').flatMap(team => team.trim() || []);
  if (!teams.length) return null;
  const config = slackConfigurationSchema.parse(JSON.parse(env.SLACK_CONFIGURATION ?? ''));
  if (!config.memberLinking || teams.some(team => !slackId.safeParse(team).success))
    throw new Error('slack-prepared-replies-configuration-invalid');
  return {
    appId: config.appId,
    teams,
    cipher: slackCredentialCipher(JSON.parse(env.SLACK_CREDENTIAL_KEYS ?? '')),
  };
}
let objects: ReturnType<typeof chatObjectStore> | undefined;
export function slackActionsFromEnvironment(): SlackActionsFactory | undefined {
  const settings = slackActionSettings();
  if (!settings) return undefined;
  return runtime => {
    objects ??= chatObjectStore();
    return createSlackActions({ ...settings, runtime, ...(objects ? { images: createFiles(runtime, objects) } : {}) });
  };
}
