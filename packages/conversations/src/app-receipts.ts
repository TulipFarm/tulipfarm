import { z } from 'zod';
import { appReferenceSchema } from './contracts.ts';
import type { SavedToolLookup, SavedToolRecords } from './saved-tool-records.ts';

// eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
const buildTool = 'apps.preview.build';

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

const savedApp = (row: { tool: string; output?: unknown }) => {
  const output = z.object({ result: z.unknown() }).safeParse(row.output);
  if (row.tool === 'apps.create') return { appId: createdSchema.safeParse(output.data?.result).data?.id };
  if (row.tool !== buildTool && row.tool !== 'apps.code.run') return {};
  return builtSchema.safeParse(output.data?.result).data ?? {};
};

const readableApps: SavedToolLookup = {
  relation: 'tf_apps',
  keys: row => {
    const { appId } = savedApp(row);
    return appId ? [appId] : [];
  },
  read: (table, keys, actor) => ({
    text: `SELECT a.id AS key, a.slug, a.title, a.kind, a.public_name, a.live_release_id FROM ${table('tf_apps')} a
      WHERE a.id = ANY($1::uuid[]) AND a.archived_at IS NULL AND EXISTS (
        SELECT 1 FROM ${table('tf_app_grants')} g
        JOIN ${table('tf_memberships')} m ON m.id = $2 AND m.removed_at IS NULL
        WHERE g.app_id = a.id AND (
          g.grantee = 'workspace'
          OR g.membership_id = m.id
          OR g.team_id IN (SELECT team_id FROM ${table('tf_member_teams')} WHERE membership_id = m.id)
        )
      )`,
    values: [keys, actor?.membershipId],
  }),
};

const appBuilds: SavedToolLookup = {
  relation: 'tf_app_builds',
  keys: row => {
    const app = savedApp(row);
    return 'buildId' in app && app.buildId ? [app.buildId] : [];
  },
  read: (table, keys) => ({
    text: `SELECT id AS key, app_id, status FROM ${table('tf_app_builds')} WHERE id = ANY($1::text[])`,
    values: [keys],
  }),
};

export async function appReferences(saved: SavedToolRecords, row: { tool: string; status: string; output?: unknown }) {
  if (
    row.status !== 'completed' ||
    (row.tool !== 'apps.create' && row.tool !== buildTool && row.tool !== 'apps.code.run')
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
  const current = (await saved.find(readableApps, candidate.appId)) as
    | {
        key: string;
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
    const build = (await saved.find(appBuilds, buildId)) as
      | { app_id: string; status: 'queued' | 'running' | 'succeeded' | 'failed' }
      | undefined;
    if (build?.app_id === current.key) buildStatus = build.status;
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
