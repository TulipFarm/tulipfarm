import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AccessDenied,
  deferRemoteSourceChecks,
  flushDeferredRemoteSourceChecks,
  type HumanActor,
  lockAndResolveHuman,
  lockAuthorization,
  uuidSchema,
} from '@tulipfarm/access';
import { authorizeChat } from '@tulipfarm/conversations/chat-access';
import { ensureSystemFolder, FileError, syncFileGrantsForOrigin, type createFiles } from '@tulipfarm/files';
import {
  changeList,
  planDocumentModel,
  planDocumentPdfLimit,
  planDocumentSectionsSchema,
  planStamp,
  type PlanDocumentInput,
  type PlanDocumentRenderJob,
  type PlanDocumentRenderResult,
} from '@tulipfarm/plan-documents';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { relation, type AgentStorage } from './store.ts';
import {
  currentRevision,
  notifyPlanChange,
  planDocumentsVersion,
  planPdfRequestsVersion,
  requireDocumentSources,
  type PlanTransaction,
} from './plans.ts';
import { AgentPlanError, planDocumentErrorSchema } from './plan-contracts.ts';
import { subjectsWithoutPlanSources } from './plan-share.ts';

export const planDocumentCompatibility = Object.freeze({
  minimum: planDocumentsVersion,
  maximum: commonCompatibility.maximum,
});
export type PlanDocumentError = z.infer<typeof planDocumentErrorSchema>;
export type PlanDocumentMode = 'auto' | 'retry';
export type PlanDocumentTarget = { revision: number; generation: number; pdf?: string | null };
export type SavedPlanPdf =
  | { status: 'ready'; fileId: string; version: number; current: boolean }
  | { status: 'saving' }
  | { status: 'failed'; error: PlanDocumentError };
export type PreparedPlanDocument = PlanDocumentTarget & { job: PlanDocumentRenderJob };
export type PlanDocumentNames = (userIds: readonly string[]) => Promise<ReadonlyMap<string, string>>;
export type PlanDocumentObjects = {
  read: (key: string, size: number) => Promise<Uint8Array>;
  remove: (key: string) => Promise<void>;
};
type Files = ReturnType<typeof createFiles>;

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const newFileId = (planId: string, request: string) => {
  const hex = createHash('sha256').update(`plan-document-file:${planId}:${request}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
export function planDocumentFileName(title: string) {
  const base =
    [...title]
      .map(char =>
        char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127 || char === '/' || char === '\\' ? ' ' : char,
      )
      .join('')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240)
      .replace(/[\uD800-\uDBFF]$/, '')
      .trim() || 'Plan';
  return `${base}.pdf`;
}

const snapshotSchema = z.object({
  title: z.string(),
  brief: z.string(),
  requirements: z.array(z.object({ key: z.string(), description: z.string() })).catch([]),
  prerequisites: z
    .array(
      z.object({
        key: z.string(),
        title: z.string(),
        status: z.enum(['verified', 'blocked', 'unknown']).catch('unknown'),
      }),
    )
    .catch([]),
  tasks: z.array(
    z.object({
      key: z.string(),
      parent: z.string().nullable(),
      kind: z.enum(['group', 'work']),
      order: z.enum(['parallel', 'serial']),
      title: z.string(),
      brief: z.string(),
      criteria: z.array(z.string()),
      dependsOn: z.array(z.string()),
      assignee: z.string().nullable(),
    }),
  ),
  budget: z.object({
    toolCalls: z.number(),
    activeMilliseconds: z.number(),
  }),
  document: z.record(z.string(), z.unknown()).nullable().catch(null),
});
type Snapshot = z.infer<typeof snapshotSchema>;

function documentInput(
  snapshot: Snapshot,
  revision: number,
  generatedAt: string,
  starterName: string,
): PlanDocumentInput {
  const sections = planDocumentSectionsSchema.safeParse(snapshot.document);
  return {
    title: snapshot.title,
    brief: snapshot.brief,
    starterName,
    contentRevision: revision,
    generatedAt,
    requirements: snapshot.requirements,
    prerequisites: snapshot.prerequisites,
    tasks: snapshot.tasks.map(task => ({
      ...task,
      assignee:
        task.assignee === null
          ? null
          : task.assignee === 'Main agent'
            ? { kind: 'coordinator' as const }
            : { kind: 'agent' as const, name: task.assignee },
    })),
    budget: {
      toolCalls: snapshot.budget.toolCalls,
      activeMinutes: Math.ceil(snapshot.budget.activeMilliseconds / 60000),
    },
    sections: sections.success ? sections.data : { summary: snapshot.brief.trim() || snapshot.title },
  };
}

const planSchema = z.object({
  title: z.string(),
  chatId: uuidSchema,
  starterUserId: z.string(),
  starterMembershipId: uuidSchema,
  revision: z.number().int().positive(),
  fileId: uuidSchema.nullable(),
  fileDetached: z.boolean(),
  namedFrom: z.string().nullable(),
  projectId: uuidSchema.nullable(),
  request: uuidSchema.nullable(),
  requestDispatched: z.boolean(),
  pdfError: planDocumentErrorSchema.nullable(),
});
type Plan = z.infer<typeof planSchema>;
const planQuery = (tx: PlanTransaction, lock: boolean) =>
  `SELECT p.title, p.conversation_id AS "chatId", p.starter_user_id AS "starterUserId", p.starter_membership_id AS "starterMembershipId",
    p.content_revision AS revision, p.document_file_id AS "fileId", p.document_file_detached AS "fileDetached",
    p.document_file_named_from AS "namedFrom", c.project_id AS "projectId",
    ${
      tx.commonVersion >= planPdfRequestsVersion
        ? 'p.document_pdf_request AS request, p.document_pdf_dispatched_at IS NOT NULL AS "requestDispatched", p.document_pdf_error AS "pdfError"'
        : 'NULL::uuid AS request, false AS "requestDispatched", NULL::text AS "pdfError"'
    }
  FROM ${relation(tx, 'tf_agent_plans')} p JOIN ${relation(tx, 'tf_conversations')} c ON c.id=p.conversation_id
  WHERE p.id=$1 ${lock ? 'FOR UPDATE OF p' : ''}`;
async function loadPlan(tx: PlanTransaction, planId: string, lock: boolean) {
  return planSchema.optional().parse((await tx.client.query(planQuery(tx, lock), [planId])).rows[0]);
}
async function approvals(tx: PlanTransaction, planId: string) {
  const rows = z
    .array(
      z.object({
        revision: z.number().int().positive(),
        approvedAt: z.string(),
        timeZone: z.string(),
        userId: z.string().nullable(),
      }),
    )
    .parse(
      (
        await tx.client.query(
          `SELECT a.revision, to_json(a.approved_at)#>>'{}' AS "approvedAt", a.time_zone AS "timeZone", m.user_id AS "userId"
          FROM ${relation(tx, 'tf_agent_plan_approvals')} a LEFT JOIN ${relation(tx, 'tf_memberships')} m ON m.id=a.approved_by_membership_id
          WHERE a.plan_id=$1 ORDER BY a.approved_at DESC, a.revision DESC`,
          [planId],
        )
      ).rows,
    );
  return { count: rows.length, latest: rows[0] ?? null };
}
async function target(tx: PlanTransaction, planId: string, revision: number): Promise<PlanDocumentTarget> {
  return { revision, generation: (await approvals(tx, planId)).count };
}
async function documentRow(tx: PlanTransaction, planId: string, at: PlanDocumentTarget) {
  return z
    .object({ status: z.enum(['pending', 'rendering', 'ready', 'failed']), htmlKey: uuidSchema.nullable() })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT status, html_object_key AS "htmlKey" FROM ${relation(tx, 'tf_agent_plan_documents')} WHERE plan_id=$1 AND revision=$2 AND generation=$3`,
          [planId, at.revision, at.generation],
        )
      ).rows[0],
    );
}

export function createPlanDocumentStore(runtime: AgentStorage) {
  const transaction = <T>(workspaceId: string, operation: (tx: PlanTransaction) => Promise<T>) =>
    runtime.transaction(uuidSchema.parse(workspaceId), planDocumentCompatibility, operation);
  const sharingTransaction = <T>(workspaceId: string, operation: (tx: PlanTransaction) => Promise<T>) =>
    deferRemoteSourceChecks(() => transaction(workspaceId, operation));
  const humanTransaction = <T>(
    workspaceId: string,
    user: string,
    operation: (tx: PlanTransaction, actor: HumanActor) => Promise<T>,
  ) =>
    transaction(workspaceId, async tx => {
      return operation(tx, await lockAndResolveHuman(tx, user));
    });
  async function readablePlan(tx: PlanTransaction, actor: HumanActor, planId: string, lock = false) {
    const plan = await loadPlan(tx, uuidSchema.parse(planId), lock);
    if (!plan) throw new AccessDenied();
    const chat = z
      .object({ owner: z.boolean(), projectId: uuidSchema.nullable() })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT (owner_user_id=$2 AND owner_membership_id=$3) AS owner, project_id AS "projectId"
            FROM ${relation(tx, 'tf_conversations')} WHERE id=$1 AND kind='private' AND deleted_at IS NULL`,
            [plan.chatId, actor.userId, actor.membershipId],
          )
        ).rows[0],
      );
    if (!chat) throw new AccessDenied();
    await authorizeChat(tx, actor, chat, 'read');
    return plan;
  }
  const isStarter = (plan: Plan, actor: HumanActor) =>
    plan.starterUserId === actor.userId && plan.starterMembershipId === actor.membershipId;
  async function notify(tx: PlanTransaction, workspaceId: string, planId: string, plan: Plan) {
    await notifyPlanChange(tx, workspaceId, { id: planId, chatId: plan.chatId });
  }
  async function lockedPlan(tx: PlanTransaction, planId: string) {
    const plan = await loadPlan(tx, planId, true);
    if (!plan) throw new AccessDenied();
    return plan;
  }
  async function fileGone(tx: PlanTransaction, fileId: string) {
    const file = (
      await tx.client.query(
        `SELECT 1 FROM ${relation(tx, 'tf_files')} WHERE id=$1 AND kind='file' AND ready AND trashed_at IS NULL AND deleting_at IS NULL`,
        [fileId],
      )
    ).rowCount;
    return !file;
  }
  async function unlinkGone(tx: PlanTransaction, planId: string, plan: Plan) {
    if (!plan.fileDetached && !(plan.fileId && (await fileGone(tx, plan.fileId)))) return plan;
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_agent_plans')} SET document_file_id=NULL, document_file_detached=false, document_file_named_from=NULL WHERE id=$1`,
      [planId],
    );
    return { ...plan, fileId: null, fileDetached: false, namedFrom: null };
  }
  async function linkFiled(tx: PlanTransaction, planId: string, plan: Plan, fileId: string) {
    if (plan.fileId || (await fileGone(tx, fileId))) return plan;
    const namedFrom = planDocumentFileName(plan.title);
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_agent_plans')} SET document_file_id=$2, document_file_named_from=$3, document_file_detached=false WHERE id=$1`,
      [planId, fileId, namedFrom],
    );
    return { ...plan, fileId, fileDetached: false, namedFrom };
  }
  async function savedVersion(tx: PlanTransaction, planId: string, fileId: string, at?: PlanDocumentTarget) {
    return z
      .object({ version: z.number().int().positive() })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT pdf_file_version AS version FROM ${relation(tx, 'tf_agent_plan_documents')}
            WHERE plan_id=$1 AND pdf_file_id=$2 ${at ? 'AND revision=$3 AND generation=$4' : ''}
            ORDER BY revision DESC, generation DESC LIMIT 1`,
            [planId, fileId, ...(at ? [at.revision, at.generation] : [])],
          )
        ).rows[0],
      )?.version;
  }
  async function shareWithProject(tx: PlanTransaction, planId: string, plan: Plan, fileId: string) {
    const members = plan.projectId
      ? z.array(z.object({ id: uuidSchema })).parse(
          (
            await tx.client.query(
              `SELECT pm.membership_id AS id FROM ${relation(tx, 'tf_project_members')} pm
              JOIN ${relation(tx, 'tf_memberships')} m ON m.id=pm.membership_id AND m.removed_at IS NULL
              WHERE pm.project_id=$1 AND pm.removed_at IS NULL AND pm.membership_id<>$2`,
              [plan.projectId, plan.starterMembershipId],
            )
          ).rows,
        )
      : [];
    const subjects = members.map(({ id }) => ({ kind: 'individual' as const, id }));
    const excluded = new Set((await subjectsWithoutPlanSources(tx, planId, subjects)).map(({ id }) => id));
    flushDeferredRemoteSourceChecks();
    await syncFileGrantsForOrigin(
      tx,
      fileId,
      `plan-project:${planId}`,
      subjects.filter(({ id }) => !excluded.has(id)).map(subject => ({ subject, role: 'viewer' as const })),
    );
  }
  async function savePage(
    tx: PlanTransaction,
    planId: string,
    at: PlanDocumentTarget,
    html: PlanDocumentRenderResult['html'],
    stampTone?: string,
  ): Promise<string | null> {
    const row = await documentRow(tx, planId, at);
    if (row?.status === 'ready' && row.htmlKey) return row.htmlKey === html.key ? null : html.key;
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_agent_plan_documents')} SET status='ready', error=NULL, html_object_key=$4, html_size=$5, html_digest=$6,
        stamp_tone=COALESCE($7, stamp_tone), rendered_at=clock_timestamp(), updated_at=clock_timestamp()
      WHERE plan_id=$1 AND revision=$2 AND generation=$3`,
      [planId, at.revision, at.generation, html.key, html.size, html.sha256, stampTone ?? null],
    );
    return row?.htmlKey && row.htmlKey !== html.key ? row.htmlKey : null;
  }
  const requested = (plan: Plan, at: PlanDocumentTarget): at is PlanDocumentTarget & { pdf: string } =>
    !!at.pdf && plan.request === at.pdf;
  async function settleRequest(tx: PlanTransaction, planId: string, request: string, error: PlanDocumentError | null) {
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_agent_plans')} SET document_pdf_request=NULL, document_pdf_dispatched_at=NULL, document_pdf_error=$3
      WHERE id=$1 AND document_pdf_request=$2`,
      [planId, request, error],
    );
  }

  async function fail(
    workspaceId: string,
    planId: string,
    at: PlanDocumentTarget,
    error: PlanDocumentError,
    html?: PlanDocumentRenderResult['html'],
    objects?: Pick<PlanDocumentObjects, 'remove'>,
    pdfKey?: string,
  ) {
    const unused = await transaction(workspaceId, async tx => {
      const plan = await lockedPlan(tx, planId);
      let unused: string | null = null;
      if (html) unused = await savePage(tx, planId, at, html);
      else
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plan_documents')} SET status='failed', error='render', updated_at=clock_timestamp()
          WHERE plan_id=$1 AND revision=$2 AND generation=$3 AND status<>'ready'`,
          [planId, at.revision, at.generation],
        );
      if (requested(plan, at)) await settleRequest(tx, planId, at.pdf, error);
      await notify(tx, workspaceId, planId, plan);
      return unused;
    });
    for (const key of [unused, pdfKey]) if (key) await objects?.remove(key).catch(() => undefined);
  }
  async function publishPage(
    workspaceId: string,
    planId: string,
    at: PlanDocumentTarget,
    result: PlanDocumentRenderResult & { stampTone: string },
    objects: PlanDocumentObjects,
  ) {
    const { unused, wanted } = await sharingTransaction(workspaceId, async tx => {
      await lockAuthorization(tx, 'write');
      const plan = await lockedPlan(tx, planId);
      const unused = await savePage(tx, planId, at, result.html, result.stampTone);
      if (plan.fileId && !plan.fileDetached && !(await fileGone(tx, plan.fileId)))
        await shareWithProject(tx, planId, plan, plan.fileId);
      await notify(tx, workspaceId, planId, plan);
      return { unused, wanted: requested(plan, at) };
    });
    if (unused) await objects.remove(unused).catch(() => undefined);
    return wanted;
  }
  async function place(workspaceId: string, planId: string, at: PlanDocumentTarget & { pdf: string }, sha: string) {
    return transaction(workspaceId, async tx => {
      await lockAuthorization(tx, 'write');
      const locked = await lockedPlan(tx, planId);
      if (!requested(locked, at)) return null;
      const starter = (
        await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_memberships')} WHERE id=$1 AND user_id=$2 AND removed_at IS NULL`,
          [locked.starterMembershipId, locked.starterUserId],
        )
      ).rowCount;
      if (!starter) return { kind: 'unfiled' as const };
      const unlinked = await unlinkGone(tx, planId, locked);
      const requestFileId = newFileId(planId, at.pdf);
      const plan = unlinked.fileId ? unlinked : await linkFiled(tx, planId, unlinked, requestFileId);
      if (plan.fileId) {
        const latest = z
          .object({ version: z.number().int().positive(), sha256: z.string() })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT version, sha256 FROM ${relation(tx, 'tf_file_versions')} WHERE file_id=$1 ORDER BY version DESC LIMIT 1`,
                [plan.fileId],
              )
            ).rows[0],
          );
        return {
          kind: 'version' as const,
          plan,
          fileId: plan.fileId,
          filed: latest?.sha256 === sha ? latest.version : null,
        };
      }
      const actor: HumanActor = { kind: 'human', userId: plan.starterUserId, membershipId: plan.starterMembershipId };
      return {
        kind: 'create' as const,
        plan,
        fileId: requestFileId,
        folderId: await ensureSystemFolder(tx, actor, 'plans'),
      };
    });
  }
  async function publishPdf(
    workspaceId: string,
    planId: string,
    at: PlanDocumentTarget & { pdf: string },
    pdf: PlanDocumentRenderResult['pdf'],
    files: Files,
    objects: PlanDocumentObjects,
  ) {
    const failed = (error: PlanDocumentError) =>
      transaction(workspaceId, async tx => {
        const plan = await lockedPlan(tx, planId);
        if (!requested(plan, at)) return;
        await settleRequest(tx, planId, at.pdf, error);
        await notify(tx, workspaceId, planId, plan);
      });
    if (pdf === undefined) return failed('render');
    if (!pdf || pdf.size > planDocumentPdfLimit) return failed('too-large');
    const placed = await place(workspaceId, planId, at, pdf.sha256);
    if (!placed) return;
    if (placed.kind === 'unfiled') return failed('files');
    const { plan, fileId } = placed;
    const name = planDocumentFileName(plan.title);
    let version: number;
    try {
      if (placed.kind === 'version' && placed.filed !== null) version = placed.filed;
      else {
        const content = await objects.read(pdf.key, pdf.size);
        if (sha256(content) !== pdf.sha256) throw new Error('plan-document-integrity');
        if (placed.kind === 'create') {
          await files.createDerived(
            workspaceId,
            plan.starterUserId,
            fileId,
            { name, parentId: placed.folderId, mediaType: 'application/pdf' },
            content,
          );
          await transaction(workspaceId, async tx => linkFiled(tx, planId, await lockedPlan(tx, planId), fileId));
          version = 1;
        } else
          version = (
            await files.addVersion(
              workspaceId,
              { kind: 'file-owner' },
              fileId,
              { mediaType: 'application/pdf', content },
              'plan-document',
            )
          ).version;
      }
    } catch (error) {
      if (error instanceof FileError && (error.code === 'quota' || error.code === 'size'))
        return failed(error.code === 'quota' ? 'quota' : 'too-large');
      const gone =
        (placed.kind === 'create' && error instanceof FileError && error.code === 'conflict') ||
        (placed.kind === 'version' && (await transaction(workspaceId, tx => fileGone(tx, fileId))));
      if (!gone) throw error;
      return failed('files');
    }
    if (placed.kind === 'version' && plan.namedFrom && name !== plan.namedFrom) {
      const unrenamed = await transaction(workspaceId, async tx =>
        Boolean(
          (
            await tx.client.query(`SELECT 1 FROM ${relation(tx, 'tf_files')} WHERE id=$1 AND name=$2`, [
              fileId,
              plan.namedFrom,
            ])
          ).rowCount,
        ),
      );
      if (unrenamed)
        await files.rename(workspaceId, plan.starterUserId, fileId, name).then(
          () =>
            transaction(workspaceId, tx =>
              tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plans')} SET document_file_named_from=$2 WHERE id=$1`, [
                planId,
                name,
              ]),
            ),
          () => undefined,
        );
    }
    await sharingTransaction(workspaceId, async tx => {
      await lockAuthorization(tx, 'write');
      const current = await lockedPlan(tx, planId);
      if (!requested(current, at)) return;
      if (current.fileId !== fileId || (await fileGone(tx, fileId))) {
        await settleRequest(tx, planId, at.pdf, 'files');
      } else {
        await shareWithProject(tx, planId, current, fileId);
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plan_documents')} SET pdf_file_id=$4, pdf_file_version=$5, updated_at=clock_timestamp()
          WHERE plan_id=$1 AND revision=$2 AND generation=$3`,
          [planId, at.revision, at.generation, fileId, version],
        );
        await settleRequest(tx, planId, at.pdf, null);
      }
      await notify(tx, workspaceId, planId, current);
    });
  }

  return {
    async claim(workspaceId: string, planId: string): Promise<boolean> {
      return transaction(workspaceId, async tx => {
        const plan = await loadPlan(tx, planId, true);
        if (!plan) return false;
        const at = await target(tx, planId, plan.revision);
        const saving =
          plan.request && !plan.requestDispatched
            ? (
                await tx.client.query(
                  `UPDATE ${relation(tx, 'tf_agent_plans')} SET document_pdf_dispatched_at=clock_timestamp() WHERE id=$1`,
                  [planId],
                )
              ).rowCount
            : 0;
        if (await documentRow(tx, planId, at)) return Boolean(saving);
        await currentRevision(tx, planId);
        const inserted = await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_documents')} (plan_id,revision,generation,dispatched_at) VALUES ($1,$2,$3,clock_timestamp())
          ON CONFLICT DO NOTHING`,
          [planId, at.revision, at.generation],
        );
        return Boolean(inserted.rowCount || saving);
      });
    },
    async stalled(workspaceId: string): Promise<string[]> {
      return transaction(workspaceId, async tx => {
        const due = async (sql: string) =>
          z
            .array(z.object({ planId: uuidSchema }))
            .parse((await tx.client.query(sql)).rows)
            .map(row => row.planId);
        const pages = await due(
          `UPDATE ${relation(tx, 'tf_agent_plan_documents')} d SET dispatched_at=clock_timestamp()
          FROM (SELECT plan_id, revision, generation FROM ${relation(tx, 'tf_agent_plan_documents')}
            WHERE status IN ('pending','rendering') AND (dispatched_at IS NULL OR dispatched_at < clock_timestamp() - interval '10 minutes')
            ORDER BY dispatched_at NULLS FIRST LIMIT 50 FOR UPDATE SKIP LOCKED) due
          WHERE d.plan_id=due.plan_id AND d.revision=due.revision AND d.generation=due.generation
          RETURNING d.plan_id AS "planId"`,
        );
        if (tx.commonVersion < planPdfRequestsVersion) return pages;
        const pdfs = await due(
          `UPDATE ${relation(tx, 'tf_agent_plans')} p SET document_pdf_dispatched_at=clock_timestamp()
          FROM (SELECT id FROM ${relation(tx, 'tf_agent_plans')}
            WHERE document_pdf_request IS NOT NULL
              AND (document_pdf_dispatched_at IS NULL OR document_pdf_dispatched_at < clock_timestamp() - interval '10 minutes')
            ORDER BY document_pdf_dispatched_at NULLS FIRST LIMIT 50 FOR UPDATE SKIP LOCKED) due
          WHERE p.id=due.id RETURNING p.id AS "planId"`,
        );
        return [...new Set([...pages, ...pdfs])];
      });
    },
    async prepare(
      workspaceId: string,
      planId: string,
      mode: PlanDocumentMode,
      names: PlanDocumentNames,
    ): Promise<PreparedPlanDocument | null> {
      const source = await transaction(workspaceId, async tx => {
        const plan = await loadPlan(tx, planId, true);
        if (!plan) return null;
        await currentRevision(tx, planId);
        const { count, latest } = await approvals(tx, planId);
        const at = { revision: plan.revision, generation: count };
        const row = await documentRow(tx, planId, at);
        const wanted = plan.request;
        if (!wanted && (row?.status === 'ready' || (row?.status === 'failed' && mode !== 'retry'))) return null;
        if (wanted)
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_agent_plans')} SET document_pdf_dispatched_at=clock_timestamp() WHERE id=$1`,
            [planId],
          );
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plan_documents')} SET status='failed', error='render', updated_at=clock_timestamp()
          WHERE plan_id=$1 AND status IN ('pending','rendering') AND (revision,generation)<>($2,$3)`,
          [planId, at.revision, at.generation],
        );
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_documents')} AS d (plan_id,revision,generation,status,dispatched_at) VALUES ($1,$2,$3,'rendering',clock_timestamp())
          ON CONFLICT (plan_id,revision,generation) DO UPDATE SET status='rendering', error=NULL, dispatched_at=clock_timestamp(), updated_at=clock_timestamp()
          WHERE d.status<>'ready'`,
          [planId, at.revision, at.generation],
        );
        const revisions = z
          .array(
            z.object({
              revision: z.number().int().positive(),
              snapshot: z.unknown(),
              changeKind: z.enum(['starter', 'runtime']),
              createdAt: z.string(),
            }),
          )
          .parse(
            (
              await tx.client.query(
                `SELECT revision, snapshot, change_kind AS "changeKind", to_json(created_at)#>>'{}' AS "createdAt"
                FROM ${relation(tx, 'tf_agent_plan_revisions')} WHERE plan_id=$1 AND revision BETWEEN $2 AND $3 ORDER BY revision DESC`,
                [planId, Math.min(latest?.revision ?? at.revision, at.revision), at.revision],
              )
            ).rows,
          );
        const [current] = revisions;
        if (!current || current.revision !== at.revision) throw new AgentPlanError('document-unavailable');
        return { plan, at, current, history: [...revisions].reverse(), approval: latest };
      });
      if (!source) return null;
      const { plan, at, current, history, approval } = source;
      const people = await names(
        [plan.starterUserId, ...(approval?.userId ? [approval.userId] : [])].filter(
          (id, index, all) => all.indexOf(id) === index,
        ),
      );
      const starterName = people.get(plan.starterUserId) || 'Unknown member';
      const approverName = (approval?.userId && people.get(approval.userId)) || 'Unknown member';
      const timeZone = approval?.timeZone ?? 'UTC';
      const input = documentInput(snapshotSchema.parse(current.snapshot), at.revision, current.createdAt, starterName);
      const revisionModel = (revision: (typeof history)[number]) =>
        planDocumentModel(
          documentInput(snapshotSchema.parse(revision.snapshot), revision.revision, current.createdAt, starterName),
        );
      const changes = history
        .slice(1)
        .flatMap((revision, index) =>
          changeList(revisionModel(history[index]!), revisionModel(revision), revision.changeKind),
        );
      const model = planDocumentModel({
        ...input,
        approval: approval ? { approverName, approvedAt: approval.approvedAt, revision: approval.revision } : null,
        changes,
      });
      const stamp = planStamp({
        ...(approval ? { approval: { approverName, approvedAt: approval.approvedAt } } : {}),
        contentRevision: at.revision,
        ...(approval ? { approvedRevision: approval.revision } : {}),
        timeZone,
      });
      return { ...at, pdf: plan.request, job: { workspaceId, model, stamp, timeZone, pdf: !!plan.request } };
    },
    fail,
    async publish(
      workspaceId: string,
      planId: string,
      at: PlanDocumentTarget,
      result: PlanDocumentRenderResult & { stampTone: string },
      files: Files,
      objects: PlanDocumentObjects,
    ) {
      if ((await publishPage(workspaceId, planId, at, result, objects)) && at.pdf)
        await publishPdf(workspaceId, planId, { ...at, pdf: at.pdf }, result.pdf, files, objects);
      if (result.pdf) await objects.remove(result.pdf.key).catch(() => undefined);
    },
    async page(workspaceId: string, user: string, planId: string, revision: number) {
      return deferRemoteSourceChecks(() =>
        humanTransaction(workspaceId, user, async (tx, actor) => {
          await readablePlan(tx, actor, planId);
          await requireDocumentSources(tx, actor, planId);
          const page = z
            .object({ key: uuidSchema, size: z.number().int().positive(), sha256: z.string() })
            .optional()
            .parse(
              (
                await tx.client.query(
                  `SELECT html_object_key AS key, html_size AS size, html_digest AS sha256
                  FROM ${relation(tx, 'tf_agent_plan_documents')} WHERE plan_id=$1 AND revision=$2 AND html_object_key IS NOT NULL
                  ORDER BY generation DESC LIMIT 1`,
                  [planId, z.number().int().positive().parse(revision)],
                )
              ).rows[0],
            );
          if (!page) throw new AgentPlanError('document-unavailable');
          return page;
        }),
      );
    },
    async retry(workspaceId: string, user: string, planId: string): Promise<PlanDocumentMode | null> {
      return humanTransaction(workspaceId, user, async (tx, actor) => {
        const plan = await readablePlan(tx, actor, planId, true);
        if (!isStarter(plan, actor)) throw new AgentPlanError('not-starter');
        const at = await target(tx, planId, plan.revision);
        const row = await documentRow(tx, planId, at);
        if (row && row.status !== 'failed') return null;
        await currentRevision(tx, planId);
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_documents')} (plan_id,revision,generation,dispatched_at) VALUES ($1,$2,$3,clock_timestamp())
          ON CONFLICT (plan_id,revision,generation) DO UPDATE SET status='pending', error=NULL, dispatched_at=clock_timestamp(), updated_at=clock_timestamp()`,
          [planId, at.revision, at.generation],
        );
        await notify(tx, workspaceId, planId, plan);
        return 'retry' as const;
      });
    },
    async save(
      workspaceId: string,
      user: string,
      planId: string,
    ): Promise<Extract<SavedPlanPdf, { status: 'ready' }> | { status: 'saving'; requested: boolean }> {
      return deferRemoteSourceChecks(() =>
        humanTransaction(workspaceId, user, async (tx, actor) => {
          const locked = await readablePlan(tx, actor, planId, true);
          if (!isStarter(locked, actor)) throw new AgentPlanError('not-starter');
          if (tx.commonVersion < planPdfRequestsVersion) throw new AgentPlanError('document-unavailable');
          await requireDocumentSources(tx, actor, planId);
          if (locked.request) return { status: 'saving' as const, requested: false };
          const plan = await unlinkGone(tx, planId, locked);
          if (plan.fileId) {
            const version = await savedVersion(tx, planId, plan.fileId, await target(tx, planId, plan.revision));
            if (version) return { status: 'ready' as const, fileId: plan.fileId, version, current: true };
          }
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_agent_plans')} SET document_pdf_request=gen_random_uuid(), document_pdf_dispatched_at=NULL, document_pdf_error=NULL WHERE id=$1`,
            [planId],
          );
          await notify(tx, workspaceId, planId, plan);
          return { status: 'saving' as const, requested: true };
        }),
      );
    },
    async saved(workspaceId: string, user: string, planId: string): Promise<SavedPlanPdf> {
      return humanTransaction(workspaceId, user, async (tx, actor) => {
        const plan = await readablePlan(tx, actor, planId);
        if (plan.request) return { status: 'saving' };
        if (plan.pdfError) return { status: 'failed', error: plan.pdfError };
        if (!plan.fileId || plan.fileDetached || (await fileGone(tx, plan.fileId)))
          return { status: 'failed', error: 'files' };
        const version = await savedVersion(tx, planId, plan.fileId);
        if (!version) return { status: 'failed', error: 'files' };
        const at = await target(tx, planId, plan.revision);
        return {
          status: 'ready',
          fileId: plan.fileId,
          version,
          current: Boolean(await savedVersion(tx, planId, plan.fileId, at)),
        };
      });
    },
  };
}
