import { createHash, randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { suggestWorkspaceSlug, workspaceSlugError } from './contracts.ts';
import {
  onboardingDetailsSchema,
  onboardingInputSchema,
  onboardingDraftSchema,
  onboardingProfileSchema,
  type OnboardingDetails,
  type SaveOnboardingDetails,
} from './onboarding-contracts.ts';

const rowSchema = z.object({
  id: z.uuid(),
  details: onboardingDetailsSchema,
  expires_at: z.date(),
});
const digest = (token: string) => createHash('sha256').update(token).digest('hex');
const draft = (value: unknown) => {
  const row = rowSchema.parse(value);
  return onboardingDraftSchema.parse({ id: row.id, details: row.details, expiresAt: row.expires_at.toISOString() });
};

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableJson(entry)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameDraftDetails(saved: OnboardingDetails, incoming: SaveOnboardingDetails): boolean {
  const autoSlug = !incoming.slug;
  const comparable = onboardingDetailsSchema.parse({
    ...incoming,
    slug: incoming.slug ?? saved.slug,
    ...(autoSlug && saved.autoSlug ? { autoSlug: true } : { autoSlug: undefined }),
  });
  const normalizedSaved = onboardingDetailsSchema.parse({
    ...saved,
    ...(autoSlug && saved.autoSlug ? { autoSlug: true } : { autoSlug: undefined }),
  });
  return stableJson(normalizedSaved) === stableJson(comparable);
}
export class OnboardingUnavailable extends Error {
  constructor() {
    super('This onboarding draft has expired or is unavailable. Start again.');
  }
}
export class OnboardingConflict extends Error {
  constructor() {
    super('These details changed. Save a new onboarding draft.');
  }
}

export async function workspaceUrlAvailable(pool: Pool, slug: string) {
  const result = await pool.query('SELECT EXISTS (SELECT 1 FROM app.workspaces WHERE slug = $1) AS taken', [slug]);
  return !z.object({ taken: z.boolean() }).parse(result.rows[0]).taken;
}

export async function pickWorkspaceSlug(pool: Pool, name: string): Promise<string> {
  const suggested = suggestWorkspaceSlug(name);
  const base = suggested.length >= 3 && !workspaceSlugError(suggested) ? suggested : suggested || 'workspace';
  const candidates: string[] = [];
  if (!workspaceSlugError(base)) candidates.push(base);
  const stem = base.slice(0, 41).replace(/-+$/, '') || 'workspace';
  for (let suffix = 2; suffix <= 9; suffix++) {
    const candidate = `${stem}-${suffix}`;
    if (!workspaceSlugError(candidate)) candidates.push(candidate);
  }
  for (const candidate of candidates) {
    if (await workspaceUrlAvailable(pool, candidate)) return candidate;
  }
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = `${stem}-${randomBytes(3).toString('hex')}`;
    if (!workspaceSlugError(candidate) && (await workspaceUrlAvailable(pool, candidate))) return candidate;
  }
  return `workspace-${randomBytes(4).toString('hex')}`;
}

export async function saveOnboarding(pool: Pool, token: string, details: SaveOnboardingDetails) {
  const hash = digest(token);
  const existingBeforeInsert = await pool.query(
    `SELECT * FROM app.onboarding_drafts
    WHERE token_hash = $1 AND claimed_by IS NULL AND expires_at > now()`,
    [hash],
  );
  if (existingBeforeInsert.rows[0]) {
    const saved = draft(existingBeforeInsert.rows[0]);
    if (!sameDraftDetails(saved.details, details)) throw new OnboardingConflict();
    return saved;
  }
  const autoSlug = !details.slug;
  const resolved = onboardingInputSchema.parse({
    ...details,
    slug: details.slug ?? (await pickWorkspaceSlug(pool, details.name)),
    ...(autoSlug ? { autoSlug: true } : { autoSlug: undefined }),
  });
  const result = await pool.query(
    `INSERT INTO app.onboarding_drafts (token_hash, details)
    VALUES ($1, $2) ON CONFLICT (token_hash) DO NOTHING RETURNING *`,
    [hash, resolved],
  );
  if (result.rows[0]) return draft(result.rows[0]);
  const existing = await pool.query(
    `SELECT * FROM app.onboarding_drafts
    WHERE token_hash = $1 AND claimed_by IS NULL AND expires_at > now()`,
    [hash],
  );
  if (!existing.rows[0]) throw new OnboardingUnavailable();
  const saved = draft(existing.rows[0]);
  if (!sameDraftDetails(saved.details, details)) throw new OnboardingConflict();
  return saved;
}

export async function resumeOnboarding(pool: Pool, token: string, userId: string) {
  const result = await pool.query(
    `UPDATE app.onboarding_drafts SET claimed_by = $2
    WHERE token_hash = $1 AND (claimed_by IS NULL OR claimed_by = $2) AND expires_at > now()
    RETURNING *`,
    [digest(token), userId],
  );
  if (!result.rows[0]) throw new OnboardingUnavailable();
  return draft(result.rows[0]);
}

export async function expireOnboarding(pool: Pool) {
  await pool.query(`DELETE FROM app.onboarding_drafts WHERE id IN
    (SELECT id FROM app.onboarding_drafts WHERE expires_at <= now() ORDER BY expires_at LIMIT 1000)`);
}

const savedProfileSchema = z.object({
  profile: onboardingProfileSchema,
  messages: onboardingDetailsSchema.shape.messages,
});
export type SavedOnboardingProfile = { workspaceName: string } & z.infer<typeof savedProfileSchema>;

export async function keepOnboardingProfile(
  pool: Pool,
  workspaceId: string,
  userId: string,
  details: OnboardingDetails,
) {
  if (!details.profile && details.messages.length === 0) return;
  const profile = details.profile ?? onboardingProfileSchema.parse({});
  await pool.query(
    `INSERT INTO app.onboarding_profiles (workspace_id, user_id, profile, messages)
    SELECT w.id, $2, $3, $4 FROM app.workspaces w WHERE w.id = $1 AND w.created_by = $2
    ON CONFLICT (workspace_id) DO NOTHING`,
    [workspaceId, userId, profile, JSON.stringify(details.messages)],
  );
}

export async function takeOnboardingProfile<T>(
  pool: Pool,
  workspaceId: string,
  userId: string,
  commit: (saved: SavedOnboardingProfile) => Promise<T>,
): Promise<T | null> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const row = (
      await client.query(
        `SELECT p.profile, p.messages, w.name FROM app.onboarding_profiles p JOIN app.workspaces w ON w.id = p.workspace_id
        WHERE p.workspace_id = $1 AND p.user_id = $2 AND p.continued_at IS NULL FOR UPDATE OF p`,
        [workspaceId, userId],
      )
    ).rows[0];
    if (!row) {
      await client.query('ROLLBACK');
      return null;
    }
    const saved = savedProfileSchema.parse(row);
    const result = await commit({ workspaceName: z.string().parse(row.name), ...saved });
    await client.query('UPDATE app.onboarding_profiles SET continued_at = now() WHERE workspace_id = $1', [
      workspaceId,
    ]);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
