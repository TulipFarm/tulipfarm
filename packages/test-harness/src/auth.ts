import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { Pool } from 'pg';

export const DEFAULT_TEST_AUTH_SECRET = 'tulipfarm-development-auth-secret-do-not-use-in-prod';

function canonicalEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function signSessionCookieValue(token: string, secret: string): string {
  const signature = createHmac('sha256', secret).update(token).digest('base64');
  return encodeURIComponent(`${token}.${signature}`);
}

export function buildSessionCookieHeader(token: string, secret: string, secure = false): string {
  const name = secure ? '__Secure-better-auth.session_token' : 'better-auth.session_token';
  return `${name}=${signSessionCookieValue(token, secret)}`;
}

export interface TestSession {
  user: { id: string; email: string; name: string };
  session: { id: string; userId: string; token: string };
  token: string;
  cookie: string;
  headers: Record<string, string>;
}

export async function createTestSession(
  pool: Pick<Pool, 'query'>,
  options: {
    email?: string;
    name?: string;
    userId?: string;
    secret?: string;
    secure?: boolean;
    origin?: string;
  } = {},
): Promise<TestSession> {
  const email = options.email ?? `test-${randomUUID()}@example.com`;
  const name = options.name ?? 'Test user';
  const secret = options.secret ?? process.env.BETTER_AUTH_SECRET ?? DEFAULT_TEST_AUTH_SECRET;
  const canonical = canonicalEmail(email);
  const existing = await pool.query<{ id: string }>(`SELECT id FROM app.users WHERE canonical_email = $1 LIMIT 1`, [
    canonical,
  ]);
  const userId = existing.rows[0]?.id ?? options.userId ?? randomUUID();
  if (!existing.rows[0]) {
    await pool.query(
      `INSERT INTO app.users (id, name, email, canonical_email, email_verified, created_at, updated_at)
       VALUES ($1, $2, $3, $4, true, now(), now())
       ON CONFLICT (id) DO NOTHING`,
      [userId, name, email, canonical],
    );
  }
  const sessionId = randomUUID();
  const token = randomBytes(24).toString('base64url');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
  await pool.query(
    `INSERT INTO app.sessions (id, user_id, token, expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, $4, now(), now())`,
    [sessionId, userId, token, expiresAt],
  );
  const cookie = buildSessionCookieHeader(token, secret, options.secure ?? false);
  const headers: Record<string, string> = { cookie };
  if (options.origin) headers.origin = options.origin;
  return {
    user: { id: userId, email, name },
    session: { id: sessionId, userId, token },
    token,
    cookie,
    headers,
  };
}
