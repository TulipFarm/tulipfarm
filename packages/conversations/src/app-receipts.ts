import { z } from 'zod';
import type { AuthorizationTransaction, HumanActor } from '@tulipfarm/access';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { appReferenceSchema } from './contracts.ts';

// eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
const buildTool = 'apps.preview.build';
const table = (tx: AuthorizationTransaction, name: string) => qualified(tx.schema, name);

const createdSchema = z.object({
  id: z.uuid(),
  slug: z.string(),
  title: z.string(),
  kind: z.enum(['public', 'private']),
});

const builtSchema = z.object({
  appId: z.uuid(),
  slug: z.string(),
  title: z.string(),
  buildId: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  status: z.enum(['queued', 'running', 'succeeded', 'failed']),
  published: z.boolean().optional(),
  liveUrl: z.string().nullable().optional(),
});

const pageReplacedSchema = z.object({
  appId: z.uuid(),
  slug: z.string(),
  title: z.string(),
  published: z.boolean().optional(),
});

export async function appReferences(
  tx: AuthorizationTransaction,
  actor: HumanActor,
  row: { tool: string; status: string; output?: unknown },
) {
  if (
    row.status !== 'completed' ||
    (row.tool !== 'apps.create' && row.tool !== buildTool && row.tool !== 'apps.page.replace')
  )
    return undefined;
  const wrapped = z.object({ result: z.unknown() }).safeParse(row.output);
  if (!wrapped.success) return undefined;
  let buildId: string | undefined;
  const candidate: z.infer<typeof appReferenceSchema> | null =
    row.tool === 'apps.create'
      ? (() => {
          const parsed = createdSchema.safeParse(wrapped.data.result);
          return parsed.success
            ? {
                appId: parsed.data.id,
                slug: parsed.data.slug,
                title: parsed.data.title,
                kind: parsed.data.kind,
              }
            : null;
        })()
      : row.tool === 'apps.page.replace'
        ? (() => {
            const parsed = pageReplacedSchema.safeParse(wrapped.data.result);
            return parsed.success
              ? {
                  appId: parsed.data.appId,
                  slug: parsed.data.slug,
                  title: parsed.data.title,
                  kind: 'private',
                  ...(parsed.data.published !== undefined ? { published: parsed.data.published } : {}),
                }
              : null;
          })()
        : (() => {
            const parsed = builtSchema.safeParse(wrapped.data.result);
            if (!parsed.success) return null;
            buildId = parsed.data.buildId;
            return {
              appId: parsed.data.appId,
              slug: parsed.data.slug,
              title: parsed.data.title,
              kind: 'public',
              buildStatus: parsed.data.status,
              ...(parsed.data.published !== undefined ? { published: parsed.data.published } : {}),
              ...(parsed.data.liveUrl ? { liveUrl: parsed.data.liveUrl } : {}),
            };
          })();
  if (!candidate) return undefined;
  const found = await tx.client.query(
    `SELECT a.slug, a.title, a.kind, a.public_name, a.live_release_id FROM ${table(tx, 'tf_apps')} a
     JOIN ${table(tx, 'tf_app_grants')} g ON g.app_id = a.id
     JOIN ${table(tx, 'tf_memberships')} m ON m.id = $2 AND m.removed_at IS NULL
     WHERE a.id = $1 AND a.archived_at IS NULL AND (
       g.grantee = 'workspace'
       OR g.membership_id = m.id
       OR g.team_id IN (SELECT team_id FROM ${table(tx, 'tf_member_teams')} WHERE membership_id = m.id)
     )
     LIMIT 1`,
    [candidate.appId, actor.membershipId],
  );
  const current = found.rows[0] as
    | {
        slug: string;
        title: string;
        kind: 'public' | 'private';
        public_name: string | null;
        live_release_id: string | null;
      }
    | undefined;
  if (!current) return [];
  let buildStatus = candidate.buildStatus;
  if (buildId) {
    const build = await tx.client.query(
      `SELECT status FROM ${table(tx, 'tf_app_builds')} WHERE id = $1 AND app_id = $2 LIMIT 1`,
      [buildId, candidate.appId],
    );
    const liveStatus = (build.rows[0] as { status: 'queued' | 'running' | 'succeeded' | 'failed' } | undefined)?.status;
    if (liveStatus) buildStatus = liveStatus;
  }
  const sitesDomain = process.env.TULIPFARM_APP_SITES_DOMAIN?.trim().toLowerCase() || null;
  const published = current.live_release_id !== null || candidate.published === true;
  const liveUrl =
    current.kind === 'public' && published && current.public_name && sitesDomain
      ? `https://${current.public_name}.${sitesDomain}`
      : candidate.liveUrl;
  return [
    {
      ...candidate,
      slug: current.slug,
      title: current.title,
      kind: current.kind,
      ...(buildStatus ? { buildStatus } : {}),
      ...(published ? { published: true } : {}),
      ...(liveUrl ? { liveUrl } : {}),
    },
  ];
}
