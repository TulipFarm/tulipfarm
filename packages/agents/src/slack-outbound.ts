export function slackOutboundEnabled(env: NodeJS.ProcessEnv = process.env) {
  return env.SLACK_OUTBOUND_ENABLED === 'true';
}
