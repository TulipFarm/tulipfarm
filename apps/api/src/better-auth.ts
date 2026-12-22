import { canonicalEmail } from '@tulipfarm/workspaces/canonical-email';
import {
  disposableEmailBlockingEnabled,
  disposableEmailDomains,
  isDisposableEmail,
} from '@tulipfarm/workspaces/disposable-email';
import { avatarImageSchema } from '@tulipfarm/workspaces/contracts';
import { betterAuth } from 'better-auth';
import { APIError, createAuthMiddleware } from 'better-auth/api';
import { magicLink } from 'better-auth/plugins';
import type { Pool } from 'pg';
import { loadModelCatalog, modelFamilyIdSchema } from '@tulipfarm/config';
import { emitHook, referralProgram } from '@tulipfarm/extensions';
import { identifyUser, trackEvent } from '@tulipfarm/observability';
import { createTurnstileVerifier, turnstileConfig } from './turnstile.ts';
import { publicGuideOrigins } from './public-guide-config.ts';
import { referralAuthPlugin, rememberedReferral, referralCodeForSignUp } from './referral-sign-up.ts';
import { invitationSignIn, type InvitationLinks } from './invitation-sign-in.ts';

export const authMethods = ['password', 'magic-link', 'google'] as const;
export type AuthMethod = (typeof authMethods)[number];

const loopbackHosts = ['127.0.0.1', 'localhost', '::1'];

function isLoopbackUrl(value: string | undefined) {
  if (!value?.trim()) return true;
  if (!URL.canParse(value)) return false;
  const host = new URL(value).hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  return loopbackHosts.includes(host);
}

export function localModeAllowed(env: NodeJS.ProcessEnv = process.env) {
  return (
    env.TULIPFARM_LOCAL_MODE?.trim().toLowerCase() === 'true' &&
    !env.EMAIL_PROVIDER &&
    !env.ACS_CONNECTION_STRING &&
    !env.SMTP_HOST &&
    isLoopbackUrl(env.BETTER_AUTH_URL) &&
    isLoopbackUrl(env.WEB_ORIGIN)
  );
}

export function devSessionsAllowed(env: NodeJS.ProcessEnv = process.env) {
  return (
    env.NODE_ENV !== 'production' &&
    !env.EMAIL_PROVIDER &&
    !env.ACS_CONNECTION_STRING &&
    !env.SMTP_HOST &&
    loopbackHosts.includes(env.HOST ?? '127.0.0.1')
  );
}

export function devAutoSignInAllowed(env: NodeJS.ProcessEnv = process.env) {
  return devSessionsAllowed(env) && env.DEV_AUTO_SIGN_IN?.trim().toLowerCase() !== 'false';
}

function allowedAuthMethods(value = process.env.AUTH_METHODS) {
  if (!value?.trim()) return undefined;
  const methods = new Set<AuthMethod>();
  for (const entry of value.split(',')) {
    const method = entry.trim().toLowerCase();
    if (!method) continue;
    if (!authMethods.includes(method as AuthMethod))
      throw new Error(`AUTH_METHODS accepts ${authMethods.join(', ')}; "${method}" is not one of them`);
    methods.add(method as AuthMethod);
  }
  return methods;
}

export function authConfig() {
  if ('AUTH_EMAIL_PASSWORD' in process.env)
    throw new Error(
      'AUTH_EMAIL_PASSWORD was removed. Set AUTH_METHODS instead, for example AUTH_METHODS=password,google',
    );
  const production = process.env.NODE_ENV === 'production';
  const secret = process.env.BETTER_AUTH_SECRET;
  if (production && (!secret || secret.length < 32))
    throw new Error('BETTER_AUTH_SECRET must contain at least 32 characters');
  const googleId = process.env.GOOGLE_CLIENT_ID;
  const googleSecret = process.env.GOOGLE_CLIENT_SECRET;
  if (Boolean(googleId) !== Boolean(googleSecret))
    throw new Error('Set both GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET');
  if (production && (!process.env.BETTER_AUTH_URL || !process.env.WEB_ORIGIN))
    throw new Error('Set BETTER_AUTH_URL and WEB_ORIGIN in production');
  const webOrigin = new URL(process.env.WEB_ORIGIN ?? 'http://localhost:5173').origin;
  const allowed = allowedAuthMethods();
  const mailReady = emailTransportConfigured() || devSessionsAllowed();
  const googleReady = Boolean(googleId && googleSecret);
  const allows = (method: AuthMethod) => allowed?.has(method) ?? method !== 'password';
  return {
    emailPassword: allows('password'),
    magicLink: allows('magic-link') && mailReady,
    unavailableMethods: [
      ...(allowed?.has('magic-link') && !mailReady ? (['magic-link'] as const) : []),
      ...(allowed?.has('google') && !googleReady ? (['google'] as const) : []),
    ],
    baseURL: process.env.BETTER_AUTH_URL ?? 'http://localhost:3001',
    webOrigin,
    websiteOrigin: new URL(process.env.WEBSITE_ORIGIN ?? (production ? webOrigin : 'http://localhost:5100')).origin,
    secret: secret ?? 'local-development-only-tulipfarm-auth-secret',
    google:
      googleId && googleSecret && allows('google')
        ? {
            clientId: googleId,
            clientSecret: googleSecret,
            prompt: 'select_account' as const,
            overrideUserInfoOnSignIn: false,
          }
        : undefined,
  };
}

const accountExists = () =>
  new APIError('CONFLICT', { code: 'ACCOUNT_EXISTS', message: 'An account already exists for this address.' });

const disposableEmailNotAllowed = () =>
  new APIError('BAD_REQUEST', {
    code: 'DISPOSABLE_EMAIL_NOT_ALLOWED',
    message: 'Temporary or disposable email addresses are not allowed. Use a permanent email address.',
  });

const accountBlocked = () =>
  new APIError('FORBIDDEN', {
    code: 'ACCOUNT_BLOCKED',
    message: 'This account has been suspended.',
  });

export function emailTransportConfigured(env: NodeJS.ProcessEnv = process.env) {
  return Boolean(env.EMAIL_PROVIDER || env.ACS_CONNECTION_STRING || env.SMTP_HOST);
}

export function passwordResetURL(token: string) {
  const url = new URL('/login/reset-password', authConfig().webOrigin);
  url.searchParams.set('token', token);
  return url.toString();
}

const passwordPaths = new Set(['/sign-in/email', '/sign-up/email', '/request-password-reset']);

export function createAuth(
  pool: Pool,
  sendMagicLink: (data: { email: string; url: string }) => Promise<void>,
  verifyChallenge = (token: string | null, origin?: string) => {
    const trusted = [authConfig().webOrigin, ...publicGuideOrigins()];
    if (origin && !trusted.includes(origin)) throw new APIError('FORBIDDEN', { message: 'Untrusted sign-in origin.' });
    return createTurnstileVerifier(turnstileConfig(), origin ?? authConfig().webOrigin)(token);
  },
  sendResetPassword?: (data: { email: string; url: string }) => Promise<void>,
  invitationLinks: InvitationLinks = { current: null },
) {
  const config = authConfig();
  async function aliasOfAnotherUser(email: string) {
    const address = email.trim().toLowerCase();
    const result = await pool.query<{ exact: boolean }>(
      'SELECT lower(email) = $1 AS exact FROM users WHERE lower(email) = $1 OR canonical_email = $2',
      [address, canonicalEmail(address)],
    );
    return result.rows.length > 0 && !result.rows.some(row => row.exact);
  }
  async function rejectDisposableEmail(email: string) {
    if (!disposableEmailBlockingEnabled()) return;
    if (!isDisposableEmail(email, disposableEmailDomains())) return;
    const address = email.trim().toLowerCase();
    const existing = await pool.query('SELECT 1 FROM users WHERE lower(email) = $1 LIMIT 1', [address]);
    if (existing.rowCount === 0) throw disposableEmailNotAllowed();
  }
  async function isEmailBlocked(email: string) {
    const address = email.trim().toLowerCase();
    try {
      const result = await pool.query(
        'SELECT 1 FROM users WHERE blocked_at IS NOT NULL AND (lower(email) = $1 OR canonical_email = $2) LIMIT 1',
        [address, canonicalEmail(address)],
      );
      return (result.rowCount ?? 0) > 0;
    } catch (error) {
      if ((error as { code?: string }).code === '42703') return false;
      throw error;
    }
  }
  async function isUserBlocked(userId: string) {
    try {
      const result = await pool.query('SELECT 1 FROM users WHERE id = $1 AND blocked_at IS NOT NULL LIMIT 1', [userId]);
      return (result.rowCount ?? 0) > 0;
    } catch (error) {
      if ((error as { code?: string }).code === '42703') return false;
      throw error;
    }
  }
  return betterAuth({
    appName: 'TulipFarm',
    baseURL: config.baseURL,
    basePath: '/v1/auth',
    secret: config.secret,
    database: pool,
    logger: { disabled: true },
    trustedOrigins: [config.webOrigin, ...publicGuideOrigins()],
    advanced: {
      database: { generateId: 'uuid', joins: true },
      ipAddress: { ipAddressHeaders: ['x-tulipfarm-client-ip'] },
    },
    emailAndPassword: config.emailPassword
      ? {
          enabled: true,
          revokeSessionsOnPasswordReset: true,
          resetPasswordTokenExpiresIn: 60 * 60,
          ...(sendResetPassword && {
            sendResetPassword: ({ user, token }) =>
              sendResetPassword({ email: user.email, url: passwordResetURL(token) }),
          }),
        }
      : { enabled: false },
    socialProviders: config.google ? { google: config.google } : {},
    hooks: {
      before: createAuthMiddleware(async ctx => {
        if (ctx.path !== '/sign-in/magic-link' && !(config.emailPassword && passwordPaths.has(ctx.path))) return;
        if (ctx.path === '/request-password-reset' && !ctx.request) return;
        await verifyChallenge(ctx.headers?.get('x-captcha-response') ?? null, ctx.headers?.get('origin') ?? undefined);
        const email: unknown = ctx.body?.email;
        if (typeof email === 'string' && (await isEmailBlocked(email))) throw accountBlocked();
        if (ctx.path === '/sign-in/email' || ctx.path === '/request-password-reset') return;
        if (typeof email === 'string') {
          await rejectDisposableEmail(email);
          if (await aliasOfAnotherUser(email)) throw accountExists();
        }
        const code = ctx.path === '/sign-in/magic-link' ? rememberedReferral(ctx) : undefined;
        const callback: unknown = ctx.body?.newUserCallbackURL;
        if (!code || typeof callback !== 'string' || !URL.canParse(callback)) return;
        const newUserCallbackURL = new URL(callback);
        newUserCallbackURL.searchParams.set('ref', code);
        return { context: { body: { ...ctx.body, newUserCallbackURL: newUserCallbackURL.href } } };
      }),
    },
    databaseHooks: {
      session: {
        create: {
          before: async session => {
            if (await isUserBlocked(session.userId)) throw accountBlocked();
          },
        },
      },
      user: {
        create: {
          before: async (user, context) => {
            if (await isEmailBlocked(user.email)) throw accountBlocked();
            await rejectDisposableEmail(user.email);
            if (await aliasOfAnotherUser(user.email)) throw accountExists();
            const referralCode = referralCodeForSignUp(context);
            return {
              data: {
                ...user,
                name: user.name.trim(),
                canonicalEmail: canonicalEmail(user.email),
                ...(referralCode && { referralCode }),
              },
            };
          },
          after: async user => {
            void emitHook('user.signed-up', { userId: user.id, email: user.email, name: user.name });
            identifyUser({ id: user.id, email: user.email });
            trackEvent('user_signed_up', { userId: user.id });
          },
        },
        update: {
          before: async user => {
            if (
              user.image != null &&
              !/^https:\/\/\S{1,2000}$/.test(user.image) &&
              !avatarImageSchema.safeParse(user.image).success
            )
              throw new APIError('BAD_REQUEST', { message: 'Use a PNG, JPEG, or WebP image under 32 KB.' });
            if (user.name === undefined) return;
            const name = user.name.trim();
            if (!name || name.length > 80)
              throw new APIError('BAD_REQUEST', { message: 'Enter a name between 1 and 80 characters.' });
            return { data: { ...user, name } };
          },
        },
      },
    },
    user: {
      modelName: 'users',
      fields: { emailVerified: 'email_verified', createdAt: 'created_at', updatedAt: 'updated_at' },
      additionalFields: {
        canonicalEmail: {
          type: 'string',
          required: false,
          input: false,
          returned: false,
          fieldName: 'canonical_email',
        },
        ...((referralProgram() && {
          referralCode: {
            type: 'string',
            required: false,
            input: false,
            returned: false,
            fieldName: 'referral_code',
          },
        }) as object),
        lastModelFamilyId: {
          type: 'string',
          required: false,
          fieldName: 'last_model_family_id',
          validator: {
            input: modelFamilyIdSchema.refine(id => {
              const model = loadModelCatalog().model(id);
              return !!model?.selectable && !model.paused;
            }),
          },
        },
      },
    },
    session: {
      modelName: 'sessions',
      fields: {
        userId: 'user_id',
        expiresAt: 'expires_at',
        ipAddress: 'ip_address',
        userAgent: 'user_agent',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
    },
    account: {
      modelName: 'accounts',
      accountLinking: { enabled: true, trustedProviders: ['google'], updateUserInfoOnLink: false },
      fields: {
        userId: 'user_id',
        accountId: 'account_id',
        providerId: 'provider_id',
        accessToken: 'access_token',
        refreshToken: 'refresh_token',
        idToken: 'id_token',
        accessTokenExpiresAt: 'access_token_expires_at',
        refreshTokenExpiresAt: 'refresh_token_expires_at',
        createdAt: 'created_at',
        updatedAt: 'updated_at',
      },
    },
    verification: {
      modelName: 'verifications',
      fields: { expiresAt: 'expires_at', createdAt: 'created_at', updatedAt: 'updated_at' },
      ...(config.emailPassword && {
        storeIdentifier: { default: 'plain', overrides: { 'reset-password:': 'hashed' } },
      }),
    },
    plugins: [
      magicLink({ expiresIn: 15 * 60, storeToken: 'hashed', sendMagicLink }),
      invitationSignIn(invitationLinks, config.magicLink),
      referralAuthPlugin(pool, config.baseURL.startsWith('https:')),
    ],
  });
}
