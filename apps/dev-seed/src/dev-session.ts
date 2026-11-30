import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';
import { canonicalEmail } from '@tulipfarm/workspaces/canonical-email';

const SESSION_LIFETIME_DAYS = 7;
const SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * SESSION_LIFETIME_DAYS;
const DEFAULT_DEV_AUTH_SECRET = 'local-development-only-tulipfarm-auth-secret';

export type DevSession = { user: { id: string; email: string; name: string }; cookies: string[]; cookieHeader: string };

export function signSessionCookieValue(token: string, secret: string) {
  const signature = createHmac('sha256', secret).update(token).digest('base64');
  return encodeURIComponent(`${token}.${signature}`);
}

export function buildSessionSetCookie(token: string, env: NodeJS.ProcessEnv = process.env) {
  const secret = env.BETTER_AUTH_SECRET || DEFAULT_DEV_AUTH_SECRET;
  const encoded = signSessionCookieValue(token, secret);
  const https =
    (env.BETTER_AUTH_URL ?? 'http://localhost:3001').startsWith('https://') ||
    (env.WEB_ORIGIN ?? 'http://localhost:5173').startsWith('https://');
  return https
    ? `__Secure-better-auth.session_token=${encoded}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${SESSION_COOKIE_MAX_AGE}`
    : `better-auth.session_token=${encoded}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_COOKIE_MAX_AGE}`;
}

/**
 * Mints a Better Auth compatible session directly in `app.users` and `app.sessions`
 * with an HMAC-SHA256 signed session cookie, without email or a Turnstile challenge.
 */
export function createDevSessions(pool: Pool, env: NodeJS.ProcessEnv = process.env) {
  return {
    async signIn(emailInput: string, name?: string): Promise<DevSession> {
      const email = emailInput.trim().toLowerCase();
      const trimmedName = name?.trim() ?? '';
      const existing = await pool.query<{ id: string; email: string; name: string }>(
        'SELECT id, email, name FROM app.users WHERE lower(email) = $1 LIMIT 1',
        [email],
      );
      let user = existing.rows[0];
      if (!user) {
        const inserted = await pool.query<{ id: string; email: string; name: string }>(
          `INSERT INTO app.users (id, name, email, email_verified, canonical_email, created_at, updated_at)
           VALUES ($1, $2, $3, true, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
           RETURNING id, email, name`,
          [randomUUID(), trimmedName, email, canonicalEmail(email)],
        );
        user = inserted.rows[0];
        if (!user) throw new Error('Development user was not created');
      } else if (trimmedName && !user.name) {
        await pool.query('UPDATE app.users SET name = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1', [
          user.id,
          trimmedName,
        ]);
        user = { ...user, name: trimmedName };
      }

      const token = randomBytes(24).toString('base64url');
      const expiresAt = new Date(Date.now() + SESSION_COOKIE_MAX_AGE * 1000);
      await pool.query(
        `INSERT INTO app.sessions (id, token, user_id, expires_at, created_at, updated_at)
         VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
        [randomUUID(), token, user.id, expiresAt],
      );

      const cookies = [buildSessionSetCookie(token, env)];
      const cookieHeader = cookies.map(value => value.split(';')[0]).join('; ');
      return {
        user: { id: user.id, email: user.email, name: name ?? user.name },
        cookies,
        cookieHeader,
      };
    },
  };
}
