import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyRequest } from 'fastify';
import { observeStep } from '@tulipfarm/observability';

type SessionReader<T> = { api: { getSession: (input: { headers: Headers }) => Promise<T> } };

const sessions = new WeakMap<FastifyRequest, Promise<unknown>>();

export function requestSession<T>(request: FastifyRequest, auth: SessionReader<T>): Promise<T> {
  let session = sessions.get(request) as Promise<T> | undefined;
  if (!session) {
    session = observeStep('auth.session.get', () => auth.api.getSession({ headers: fromNodeHeaders(request.headers) }));
    sessions.set(request, session);
    session.catch(() => sessions.delete(request));
  }
  return session;
}
