import { z } from 'zod';
import {
  appIdSchema,
  appSlugSchema,
  buildIdSchema,
  edgeStatus,
  operationIdSchema,
  releaseIdSchema,
  versionIdSchema,
  type AppApproval,
  type AppDefinitionIssue,
  type AppFailure,
  type AppFailureCode,
} from '@tulipfarm/apps';
import {
  appFilePathSchema,
  draftState,
  type AppBuild,
  type AppDraft,
  type AppGrant,
  type AppGrantee,
  type AppRecord,
  type AppRelease,
  type AppRole,
  type AppVersion,
} from '@tulipfarm/apps/store';
import type { DataViewEntry } from '@tulipfarm/tables/data-view-store';
import { dataViewDraftSchema } from '@tulipfarm/tables/data-views';

const requestId = z.uuid();
const title = z.string().trim().min(1).max(120);

export const workspaceParams = z.strictObject({ workspaceId: z.uuid() });
export const appParams = z.strictObject({ workspaceId: z.uuid(), appId: appIdSchema });
export const grantParams = z.strictObject({ workspaceId: z.uuid(), appId: appIdSchema, grantee: z.string().max(80) });
export const buildParams = z.strictObject({ workspaceId: z.uuid(), appId: appIdSchema, buildId: buildIdSchema });
export const operationParams = z.strictObject({
  workspaceId: z.uuid(),
  appId: appIdSchema,
  operationId: operationIdSchema,
});
export const dataViewParams = z.strictObject({ workspaceId: z.uuid(), appId: appIdSchema, viewId: z.uuid() });
export const nameParams = z.strictObject({ workspaceId: z.uuid(), name: z.string().max(80) });

export const requestBody = z.strictObject({ requestId });
export const createBody = z.strictObject({
  requestId,
  kind: z.enum(['public', 'private']),
  title,
  slug: appSlugSchema.optional(),
});
export const updateBody = z
  .strictObject({ title: title.optional(), slug: appSlugSchema.optional() })
  .refine(body => body.title !== undefined || body.slug !== undefined, { error: 'Change the title or the slug' });
export const dataViewBody = dataViewDraftSchema.omit({ appId: true }).extend({ requestId });
export const grantBody = z.strictObject({ role: z.enum(['use', 'edit']) });
export const filesQuery = z.strictObject({ path: appFilePathSchema.optional() });
const generation = z.int().min(0).optional();
export const publicPublishBody = z.strictObject({ requestId, buildId: buildIdSchema });
export const privatePublishBody = z.strictObject({ requestId, revision: z.int().min(0), generation });
export const publishBody = z.union([publicPublishBody, privatePublishBody]);
export const publicRollbackBody = z.strictObject({ requestId, releaseId: releaseIdSchema });
export const privateRollbackBody = z.strictObject({ requestId, releaseId: versionIdSchema, generation });
export const rollbackBody = z.union([publicRollbackBody, privateRollbackBody]);
export const nameBody = z.strictObject({ requestId, name: z.string().max(80) });
export const approvalBody = z.strictObject({
  requestId,
  decision: z.enum(['approve', 'reject']),
  monthlyLimitUnits: z
    .string()
    .regex(/^\d{1,40}$/)
    .nullable()
    .optional(),
});

export function parseGrantee(key: string): AppGrantee | null {
  if (key === 'workspace') return { kind: 'workspace' };
  const [kind, id] = key.split(':');
  if (!id || !z.uuid().safeParse(id).success) return null;
  if (kind === 'member') return { kind: 'member', membershipId: id.toLowerCase() as never };
  if (kind === 'team') return { kind: 'team', teamId: id.toLowerCase() };
  return null;
}

export class AppRouteFailure extends Error {
  readonly failure: Pick<AppFailure, 'code' | 'message'>;
  readonly issues: AppDefinitionIssue[];
  constructor(failure: Pick<AppFailure, 'code' | 'message'>, issues: AppDefinitionIssue[] = []) {
    super(failure.message);
    this.failure = failure;
    this.issues = issues;
  }
}

export const failure = (code: AppFailureCode, message: string) => new AppRouteFailure({ code, message });

export const failureStatus: Record<AppFailureCode, number> = {
  'not-found': 404,
  forbidden: 403,
  'approval-required': 409,
  'name-taken': 409,
  'name-reserved': 409,
  'draft-busy': 409,
  'stale-draft': 409,
  superseded: 409,
  'budget-exhausted': 409,
  'limit-exceeded': 422,
  'recipe-invalid': 422,
  'definition-invalid': 422,
  'build-failed': 422,
  'build-timeout': 422,
  'builder-unavailable': 503,
  'host-unavailable': 503,
  'publisher-unavailable': 503,
};

const approvalView = (approval: AppApproval) =>
  approval.state === 'approved'
    ? {
        ...approval,
        monthlyLimitUnits: approval.monthlyLimitUnits === null ? null : approval.monthlyLimitUnits.toString(),
      }
    : approval;

export function appSummaryView(app: AppRecord, role: AppRole | null, sitesDomain: string | null) {
  return {
    id: app.id,
    kind: app.kind,
    slug: app.slug,
    title: app.title,
    publicName: app.publicName,
    webAddress: app.publicName && sitesDomain ? `${app.publicName}.${sitesDomain}` : null,
    role,
    approval: approvalView(app.approval),
    liveReleaseId: app.liveReleaseId,
    edgeStatus: app.kind === 'public' ? edgeStatus(app.stops) : null,
    stops: app.stops,
  };
}

export function appDetailView(
  summary: ReturnType<typeof appSummaryView>,
  draft: AppDraft,
  headBuild: AppBuild | null,
  liveRelease: AppRelease | null,
) {
  return {
    ...summary,
    draft: {
      revision: draft.revision,
      headCommit: draft.headCommit,
      previewBuildId: draft.previewBuildId,
      ...draftState(draft, headBuild, liveRelease),
    },
    liveRelease,
  };
}

export const grantView = (grant: AppGrant, teamNames: ReadonlyMap<string, string>) => ({
  grantee:
    grant.grantee.kind === 'team' ? { ...grant.grantee, name: teamNames.get(grant.grantee.teamId)! } : grant.grantee,
  role: grant.role,
  grantedBy: grant.grantedBy,
});

export const buildView = (build: AppBuild) => ({
  id: build.id,
  commit: build.commit,
  recipe: build.recipe,
  builder: build.builder,
  ...build.status,
});

export const versionView = (version: AppVersion) => ({
  id: version.id,
  number: version.number,
  digest: version.digest,
  publishedBy: version.publishedBy,
  staged: true,
  live: version.live,
  createdAt: version.publishedAt,
});

export const dataViewView = ({ appId: _appId, createdAt, sharedAt, approvedAt, ...view }: DataViewEntry) => ({
  ...view,
  createdAt: createdAt.toISOString(),
  sharedAt: sharedAt?.toISOString() ?? null,
  approvedAt: approvedAt?.toISOString() ?? null,
});
