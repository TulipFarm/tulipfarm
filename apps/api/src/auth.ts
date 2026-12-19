import { createEmailDeliveryStore, emailDeliveryKeys } from '@tulipfarm/workspaces/email-delivery';
import { fromNodeHeaders } from 'better-auth/node';
import type { FastifyInstance } from 'fastify';
import { turnstileConfig } from './turnstile.ts';
import { createDevSessions, devAutoSignInAllowed, devSessionsAllowed, safeRedirectPath } from './dev-session.ts';
import { authConfig, createAuth, emailTransportConfigured, localModeAllowed } from './better-auth.ts';
import { registerAccountDetails } from './account-details.ts';
import type { InvitationLinks } from './invitation-sign-in.ts';
import { createIdentityPool } from './identity-pool.ts';

export { authConfig, createAuth } from './better-auth.ts';

export function registerAuth(app: FastifyInstance) {
  const config = authConfig();
  const turnstile = turnstileConfig();
  if (process.env.NODE_ENV === 'production' && emailTransportConfigured()) emailDeliveryKeys();
  const devLinks = devSessionsAllowed() ? new Map<string, string>() : undefined;
  const localMode = localModeAllowed();
  const { magicLink } = config;
  const devAutoSignIn = devAutoSignInAllowed();
  const localAutoSignIn = localMode && process.env.DEV_AUTO_SIGN_IN?.trim().toLowerCase() !== 'false';
  for (const method of config.unavailableMethods)
    app.log.warn({ method }, `AUTH_METHODS lists ${method}, but its credentials are missing; it stays off`);
  const pool = createIdentityPool(app);
  const passwordResetEmail = config.emailPassword && emailTransportConfigured();
  const invitationLinks: InvitationLinks = { current: null };
  const auth = createAuth(
    pool,
    async ({ email, url }) => {
      const link = new URL('/verify-email', config.webOrigin);
      link.search = new URL(url).search;
      if (devLinks) {
        devLinks.set(email.toLowerCase(), link.toString());
        app.log.info({ email, link: link.toString() }, 'Development sign-in link');
        return;
      }
      await createEmailDeliveryStore(pool, emailDeliveryKeys()).enqueueMagicLink(email, link.toString());
    },
    undefined,
    passwordResetEmail
      ? async ({ email, url }) => {
          await createEmailDeliveryStore(pool, emailDeliveryKeys()).enqueuePasswordReset(email, url);
        }
      : undefined,
    invitationLinks,
  );
  registerAccountDetails(app, { auth, identity: pool, googleEnabled: Boolean(config.google) });

  app.get('/internal/auth-options', { schema: { hide: true } }, async (_request, reply) => {
    return reply.header('Cache-Control', 'no-store').send({
      turnstileSiteKey: turnstile?.siteKey ?? null,
      google: Boolean(config.google),
      magicLink,
      ...(devAutoSignIn && { devAutoSignIn: true }),
      ...(localAutoSignIn && { localAutoSignIn: true }),
      ...(config.emailPassword && { emailPassword: true, passwordResetEmail }),
    });
  });

  if (localMode) {
    const localSessions = createDevSessions(pool);
    const ownerEmail = process.env.TULIPFARM_LOCAL_OWNER_EMAIL?.trim() || 'owner@localhost.tulipfarm';
    const ownerName = process.env.TULIPFARM_LOCAL_OWNER_NAME?.trim().slice(0, 80) || 'Local Owner';
    app.get('/local/session', { schema: { hide: true } }, async (request, reply) => {
      const query = request.query as { redirect?: unknown };
      const session = await localSessions.signIn(ownerEmail, ownerName);
      return reply
        .code(302)
        .header('Cache-Control', 'no-store')
        .header('set-cookie', session.cookies)
        .header('location', new URL(safeRedirectPath(query.redirect), config.webOrigin).toString())
        .send();
    });
  }

  if (devLinks)
    app.get('/dev/sign-in-link', { schema: { hide: true } }, async (request, reply) => {
      const email = String((request.query as { email?: unknown }).email ?? '').toLowerCase();
      const link = devLinks.get(email);
      if (!link) return reply.code(404).send({ error: 'No sign-in link' });
      devLinks.delete(email);
      return reply.header('Cache-Control', 'no-store').send({ link });
    });

  if (devLinks) {
    const devSessions = createDevSessions(pool);
    app.get('/dev/session', { schema: { hide: true } }, async (request, reply) => {
      const query = request.query as { email?: unknown; name?: unknown; redirect?: unknown };
      const email = typeof query.email === 'string' && query.email.includes('@') ? query.email : 'dev@tulipfarm.test';
      const name = typeof query.name === 'string' && query.name.trim() ? query.name.trim().slice(0, 80) : 'Dev User';
      const session = await devSessions.signIn(email, name);
      return reply
        .code(302)
        .header('Cache-Control', 'no-store')
        .header('set-cookie', session.cookies)
        .header('location', new URL(safeRedirectPath(query.redirect), config.webOrigin).toString())
        .send();
    });
  }

  app.route({
    method: ['GET', 'POST'],
    url: '/auth/*',
    bodyLimit: 16_384,
    schema: { hide: true },
    logLevel: 'silent',
    async handler(request, reply) {
      if (!magicLink && request.url.split('?')[0]?.endsWith('/auth/sign-in/magic-link'))
        return reply
          .code(404)
          .header('Cache-Control', 'no-store')
          .send({ code: 'MAGIC_LINK_DISABLED', message: 'Email sign-in links are not configured.' });
      const headers = fromNodeHeaders(request.headers);
      headers.set('x-tulipfarm-client-ip', request.ip);
      const response = await auth.handler(
        new Request(new URL(request.url, config.baseURL), {
          method: request.method,
          headers,
          ...(request.body ? { body: JSON.stringify(request.body) } : {}),
        }),
      );
      reply.code(response.status).header('Cache-Control', 'no-store');
      response.headers.forEach((value, key) => {
        if (key !== 'set-cookie') reply.header(key, value);
      });
      const cookies = response.headers.getSetCookie();
      if (cookies.length) reply.header('set-cookie', cookies);
      return reply.send(response.body ? await response.text() : null);
    },
  });
  return { auth, pool, invitationLinks };
}
