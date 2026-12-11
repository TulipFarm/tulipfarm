import type { ModelProvider } from './model-capabilities.ts';

export const chatGptEndpoint = 'https://api.openai.com/v1/';
export const claudePlanEndpoint = 'https://api.anthropic.com/';
export const copilotPlanEndpoint = 'https://api.githubcopilot.com/';

export const defaultModelEndpoints = Object.freeze({
  anthropic: 'https://api.anthropic.com/',
  openai: 'https://api.openai.com/',
  xai: 'https://api.x.ai/',
  google: 'https://generativelanguage.googleapis.com/',
  'github-copilot': copilotPlanEndpoint,
  chatgpt: chatGptEndpoint,
  claude: claudePlanEndpoint,
  copilot: copilotPlanEndpoint,
  'byok-anthropic': 'https://api.anthropic.com/',
  'byok-openai': 'https://api.openai.com/',
  'byok-xai': 'https://api.x.ai/',
  'byok-google': 'https://generativelanguage.googleapis.com/',
  'byok-openai-compatible': 'https://api.openai.com/v1/',
} as const satisfies Partial<Record<ModelProvider, string>>);

const azureHost =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.(openai\.azure\.com|cognitiveservices\.azure\.com|services\.ai\.azure\.com)$/;
const loopbackHosts = new Set(['localhost', '127.0.0.1', '::1']);
const hostPattern =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$|^[0-9a-f:.]+$/;

const bare = (hostname: string) => hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();

export type ModelEndpointHostRule = Readonly<{
  host: string;
  port: number | null;
  allowHttp: boolean;
}>;

export function modelEndpointRules(env: Record<string, string | undefined>): readonly ModelEndpointHostRule[] {
  const entries = (env.MODEL_ENDPOINT_HOSTS ?? '')
    .split(',')
    .map(entry => entry.trim())
    .filter(Boolean);
  const rules: ModelEndpointHostRule[] = [];
  for (const raw of entries) {
    const parts = raw.split(';');
    if (parts.length > 2 || (parts.length === 2 && parts[1]!.trim().toLowerCase() !== 'http'))
      throw new Error(
        `MODEL_ENDPOINT_HOSTS: ${JSON.stringify(raw)} is not a valid host entry (expected host[:port][;http])`,
      );
    const allowHttp = parts.length === 2;
    const hostPort = parts[0]!.trim();
    let host = hostPort;
    let port: number | null = null;
    if (hostPort.startsWith('[')) {
      const end = hostPort.indexOf(']');
      if (end === -1)
        throw new Error(`MODEL_ENDPOINT_HOSTS: ${JSON.stringify(raw)} is not a host name (no scheme, port or path)`);
      host = bare(hostPort.slice(0, end + 1));
      const rest = hostPort.slice(end + 1);
      if (rest) {
        if (!/^:\d+$/.test(rest)) throw new Error(`MODEL_ENDPOINT_HOSTS: ${JSON.stringify(raw)} has an invalid port`);
        port = Number(rest.slice(1));
      }
    } else if (hostPort.includes(':') && !/^[0-9a-f:]+$/i.test(hostPort)) {
      const colon = hostPort.lastIndexOf(':');
      const maybePort = hostPort.slice(colon + 1);
      if (!/^\d+$/.test(maybePort))
        throw new Error(`MODEL_ENDPOINT_HOSTS: ${JSON.stringify(raw)} is not a host name (no scheme, port or path)`);
      host = bare(hostPort.slice(0, colon));
      port = Number(maybePort);
    } else {
      host = bare(hostPort);
    }
    if (port !== null && (!Number.isInteger(port) || port < 1 || port > 65535))
      throw new Error(`MODEL_ENDPOINT_HOSTS: ${JSON.stringify(raw)} has an invalid port`);
    if (!hostPattern.test(host))
      throw new Error(`MODEL_ENDPOINT_HOSTS: ${JSON.stringify(raw)} is not a host name (no scheme, port or path)`);
    rules.push(Object.freeze({ host, port, allowHttp }));
  }
  return Object.freeze(rules);
}

export function modelEndpointHosts(env: Record<string, string | undefined>): ReadonlySet<string> {
  return new Set(modelEndpointRules(env).map(rule => rule.host));
}

export function modelEndpointShapeProblem(endpoint: string): string | null {
  if (!URL.canParse(endpoint)) return 'is not a URL';
  const url = new URL(endpoint);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'must use https';
  if (url.username || url.password) return 'must not contain credentials';
  if (url.search || url.hash || endpoint.includes('?') || endpoint.includes('#'))
    return 'must not have a query or fragment';
  return null;
}

export function normalizeModelEndpoint(endpoint: string): string {
  const url = new URL(endpoint);
  return `${url.origin}${url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`}`;
}

export function modelEndpointProblem(
  provider: ModelProvider,
  endpoint: string,
  env: Record<string, string | undefined>,
): string | null {
  const shape = modelEndpointShapeProblem(endpoint);
  if (shape) return shape;
  if (
    provider === 'github-copilot' ||
    provider === 'chatgpt' ||
    provider === 'claude' ||
    provider === 'copilot' ||
    provider === 'byok-anthropic' ||
    provider === 'byok-openai' ||
    provider === 'byok-xai' ||
    provider === 'byok-google'
  )
    return endpoint === defaultModelEndpoints[provider] ? null : `must be ${defaultModelEndpoints[provider]}`;
  if (provider === 'byok-openai-compatible') return byokEndpointProblem(endpoint, env);
  const url = new URL(endpoint);
  if (endpoint !== normalizeModelEndpoint(endpoint)) return 'must be normalized with a trailing slash';
  const host = bare(url.hostname);
  const effectivePort = url.port ? Number(url.port) : url.protocol === 'http:' ? 80 : 443;
  let rules: readonly ModelEndpointHostRule[] | undefined;
  const loadRules = () => {
    rules ??= modelEndpointRules(env);
    return rules;
  };
  const matchesRule = (allowHttpOnly: boolean) =>
    loadRules().some(
      rule =>
        rule.host === host && (rule.port === null || rule.port === effectivePort) && (!allowHttpOnly || rule.allowHttp),
    );
  if (url.protocol === 'http:') {
    let explicitHttp = false;
    try {
      explicitHttp = matchesRule(true);
    } catch (error) {
      return (error as Error).message;
    }
    if (!explicitHttp) {
      if (!loopbackHosts.has(host)) return 'must use https (http is allowed only for localhost)';
      if (env.NODE_ENV === 'production') return 'must use https in production';
    }
  }
  const builtIn =
    provider === 'azure'
      ? url.protocol === 'https:' && !url.port && url.pathname === '/' && azureHost.test(host)
      : provider !== 'openai-compatible' && url.origin === new URL(defaultModelEndpoints[provider]).origin;
  if (builtIn) return null;
  let matched = false;
  try {
    matched = matchesRule(false);
  } catch (error) {
    return (error as Error).message;
  }
  return matched ? null : `host ${host} is not in MODEL_ENDPOINT_HOSTS`;
}

const privateIpv4 =
  /^(?:10\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|0\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;
const privateIpv6 =
  /^(?:::1?$|fc|fd|fe[89ab]|::ffff:(?:10\.|127\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.|0\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.))/i;

export function isPrivateModelIp(address: string): boolean {
  const normalized = bare(address);
  return privateIpv4.test(normalized) || privateIpv6.test(normalized);
}

export function byokEndpointProblem(
  endpoint: string,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const shape = modelEndpointShapeProblem(endpoint);
  if (shape) return shape;
  if (endpoint !== normalizeModelEndpoint(endpoint)) return 'must be normalized with a trailing slash';
  const url = new URL(endpoint);
  const host = bare(url.hostname);
  const allowLocal = env.NODE_ENV !== 'production';
  const isLoopback = loopbackHosts.has(host);
  if (url.protocol === 'http:') {
    if (!isLoopback) return 'must use https (http is allowed only for localhost)';
    if (!allowLocal) return 'must use https in production';
    return null;
  }
  if (isLoopback) return allowLocal ? null : 'must not target a loopback address in production';
  if (isPrivateModelIp(host) || host.endsWith('.local') || host.endsWith('.internal'))
    return 'must not target a private or internal address';
  return null;
}
