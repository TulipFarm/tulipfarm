import { Agent } from 'undici';

const dispatcher = new Agent({ allowH2: false }) as unknown as NonNullable<RequestInit['dispatcher']>;

export function providerFetch(input: string | URL, init: RequestInit): Promise<Response> {
  return fetch(input, { ...init, dispatcher });
}
