import { fakeGoogleResponse, fakeGoogleToken } from './fake-google.ts';

const send = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const request = input instanceof Request ? input : undefined;
  const headers = new Headers(init?.headers ?? request?.headers);
  if (headers.get('authorization') !== `Bearer ${fakeGoogleToken}`) return send(input, init);
  return fakeGoogleResponse(new URL(request?.url ?? String(input)));
};
