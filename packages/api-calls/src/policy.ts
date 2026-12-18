import { headerNameSchema } from '@tulipfarm/secrets';
import {
  McpNetworkError,
  normalizeDestination,
  parsePrivateHosts,
  type PrivateHost,
} from '@tulipfarm/workspace-mcp-transport';
import { ApiCallError, type ApiRequestBody, type ApiRequestCall } from './contracts.ts';

export const API_CALL_USER_AGENT = 'TulipFarm-ApiCall/1';
const defaultAccept = 'application/json, text/*;q=0.9, */*;q=0.8';
const credentialParts = ['key', 'token', 'secret', 'password', 'passwd', 'auth', 'session', 'signature', 'credential'];

export function isCredentialName(name: string): boolean {
  const folded = name.toLowerCase().replace(/[-_.]/g, '');
  return credentialParts.some(part => folded.includes(part));
}

const credentialMessage = (name: string) =>
  `"${name}" carries a credential. Remove it and send the credential through a secret instead; use secrets.request if the chat holds none.`;

export function apiCallPrivateHosts(env: NodeJS.ProcessEnv = process.env): PrivateHost[] {
  try {
    return parsePrivateHosts(env.API_CALL_PRIVATE_HOSTS ?? '');
  } catch (error) {
    throw new Error(
      `API_CALL_PRIVATE_HOSTS must list lower-case host names as host[:port][;http], separated by commas, without IP addresses or wildcards: ${(error as Error).message}`,
    );
  }
}

export function normalizeApiUrl(
  input: string,
  query: ApiRequestCall['query'] = [],
  privateHosts: readonly PrivateHost[] = [],
): URL {
  if (!URL.canParse(input)) throw new ApiCallError('invalid-request', 'url is not a valid absolute URL.');
  let url: URL;
  try {
    url = normalizeDestination(input, privateHosts.length ? { privateHosts } : 'public');
  } catch (error) {
    if (!(error instanceof McpNetworkError)) throw error;
    throw new ApiCallError(
      'address-denied',
      privateHosts.length
        ? 'url must be https on a public host name and the default port, or use a private host as the operator listed it, without user name, fragment or IP address.'
        : 'url must be https on a public host name and the default port, without user name, fragment or IP address.',
    );
  }
  if (/[{}]|%7b|%7d/i.test(url.href))
    throw new ApiCallError('invalid-request', 'url contains a template brace. Fill in every path parameter.');
  for (const name of url.searchParams.keys())
    if (isCredentialName(name)) throw new ApiCallError('credential-in-request', credentialMessage(name));
  for (const { name, value } of query) {
    if (isCredentialName(name)) throw new ApiCallError('credential-in-request', credentialMessage(name));
    url.searchParams.append(name, value);
  }
  return url;
}

export function requestHeaders(input: ApiRequestCall['headers'] = {}): Record<string, string> {
  const entries = Object.entries(input);
  const headers: Record<string, string> = {};
  for (const [raw, value] of entries) {
    if (isCredentialName(raw)) throw new ApiCallError('credential-in-request', credentialMessage(raw));
    const name = raw.toLowerCase();
    if (name !== 'accept' && (!headerNameSchema.safeParse(name).success || /method-override/.test(name)))
      throw new ApiCallError('invalid-request', `Header "${raw}" cannot be set by the agent.`);
    if (name in headers) throw new ApiCallError('invalid-request', `Header "${raw}" is set twice.`);
    if (!/^[\x20-\x7e]*$/.test(value))
      throw new ApiCallError('invalid-request', `Header "${raw}" must be printable ASCII.`);
    headers[name] = value;
  }
  headers.accept ??= defaultAccept;
  headers['user-agent'] = API_CALL_USER_AGENT;
  return headers;
}

const textTypes = /^(?:text\/[a-z0-9.+-]+|application\/(?:json|xml|[a-z0-9.-]+\+(?:json|xml)))$/;

export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(',')}}`;
}
export function encodeBody(body: ApiRequestBody): { body: string; contentType: string } {
  let encoded: { body: string; contentType: string };
  switch (body.kind) {
    case 'json':
      encoded = { body: canonical(body.value), contentType: 'application/json' };
      break;
    case 'form':
      encoded = {
        body: new URLSearchParams(body.fields.map(({ name, value }) => [name, value])).toString(),
        contentType: 'application/x-www-form-urlencoded',
      };
      break;
    case 'text': {
      const contentType = body.contentType.trim();
      const media = contentType.split(';')[0]!.trim().toLowerCase();
      if (!textTypes.test(media) || !/^[\x20-\x7e]*$/.test(contentType))
        throw new ApiCallError(
          'invalid-request',
          'body.contentType must be text/*, application/json, application/xml or a +json or +xml type.',
        );
      encoded = { body: body.text, contentType };
      break;
    }
  }
  return encoded;
}
