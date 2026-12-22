import { z } from 'zod';
import { observeGitHubHandles } from '@tulipfarm/github/events';
import { qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workflowCompatibility } from './authorization.ts';
import {
  githubTriggerEvents,
  idSchema,
  payloadSchema,
  type GitHubTrigger,
  type GitHubTriggerEvent,
} from './contracts.ts';

type Client = { query(text: string, values?: unknown[]): Promise<{ rows: unknown[] }> };
type Pool = Client & { connect(): Promise<Client & { release(): void }> };
type Runtime = Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
type Json = Record<string, unknown>;

export type GitHubSubscriptions = {
  replace(subscription: {
    workspaceId: string;
    workflowId: string;
    revision: string;
    generation: number;
    triggers: readonly (GitHubTrigger & { id: string })[];
  }): Promise<void>;
  remove(workspaceId: string, workflowId: string, generation: number): Promise<void>;
};

const fanOutLimit = 100;
const pendingLimit = 1000;

export function createGitHubSubscriptions(pool: Pool): GitHubSubscriptions {
  return {
    async replace({ workspaceId, workflowId, revision, generation, triggers }) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `github-workflow-subscriptions:${workspaceId}:${workflowId}`,
        ]);
        const newer = await client.query(
          'SELECT 1 FROM app.github_workflow_subscriptions WHERE workspace_id=$1 AND workflow_id=$2 AND generation>$3 LIMIT 1',
          [workspaceId, workflowId, generation],
        );
        if (newer.rows.length) {
          await client.query('ROLLBACK');
          return;
        }
        await client.query('DELETE FROM app.github_workflow_subscriptions WHERE workspace_id=$1 AND workflow_id=$2', [
          workspaceId,
          workflowId,
        ]);
        for (const trigger of triggers) {
          const account = Array.isArray(trigger.repositories) ? null : trigger.repositories.organizationId;
          await client.query(
            `INSERT INTO app.github_workflow_subscriptions (workspace_id,workflow_id,trigger_id,revision,generation,organization_id,include_future,events)
            VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [
              workspaceId,
              workflowId,
              trigger.id,
              revision,
              generation,
              account,
              account !== null,
              JSON.stringify(trigger.events),
            ],
          );
          if (Array.isArray(trigger.repositories))
            await client.query(
              `INSERT INTO app.github_workflow_subscription_repositories (workspace_id,workflow_id,trigger_id,repository_id)
              SELECT $1,$2,$3,unnest($4::text[])`,
              [workspaceId, workflowId, trigger.id, trigger.repositories],
            );
        }
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
    async remove(workspaceId, workflowId, generation) {
      await pool.query(
        'DELETE FROM app.github_workflow_subscriptions WHERE workspace_id=$1 AND workflow_id=$2 AND generation<=$3',
        [workspaceId, workflowId, generation],
      );
    },
  };
}

export function createAuthoringGitHubSubscriptions(pool: Pool): GitHubSubscriptions {
  return {
    async replace({ workspaceId, workflowId, revision, generation, triggers }) {
      await pool.query('SELECT app.replace_github_workflow_subscriptions($1,$2,$3,$4,$5::jsonb)', [
        workspaceId,
        workflowId,
        revision,
        generation,
        JSON.stringify(triggers),
      ]);
    },
    async remove(workspaceId, workflowId, generation) {
      await pool.query('SELECT app.remove_github_workflow_subscriptions($1,$2,$3)', [
        workspaceId,
        workflowId,
        generation,
      ]);
    },
  };
}

const subscriptionSchema = z.object({
  workspace_id: idSchema,
  workflow_id: idSchema,
  revision: idSchema,
  generation: z.number().int(),
});
const deliverySchema = z.looseObject({
  action: z.string().optional(),
  repository: z.looseObject({
    id: z.number().int().positive(),
    owner: z.looseObject({ id: z.number().int().positive() }).optional(),
  }),
});
const triggerMatches = (trigger: string, repository: string, owner: string, event: string, action: string) =>
  `${trigger}->>'kind'='github'
  AND (CASE WHEN jsonb_typeof(${trigger}->'repositories')='array' THEN ${trigger}->'repositories' ? ${repository}
    ELSE ${trigger}->'repositories'->>'organizationId'=${owner} END)
  AND EXISTS (SELECT 1 FROM jsonb_array_elements(${trigger}->'events') e
    WHERE e->>'event'=${event} AND (NOT e ? 'actions' OR e->'actions' ? ${action}))`;

type WaitKind = 'chat' | 'task';
type Wake = (workflowId: string) => Promise<void>;

export function createPullWaits(pool: Client) {
  return {
    async claim(workspaceId: string, id: string, effect: 'merge' | 'repair', head: string) {
      const result = await pool.query(
        `INSERT INTO app.event_wait_deliveries(workspace_id,kind,objective_id,delivery_id)
        SELECT workspace_id,kind,objective_id,$4 FROM app.event_waits WHERE workspace_id=$1 AND kind='task'
        AND objective_id=$2 AND revision=$3 AND expires_at>clock_timestamp()
        ON CONFLICT DO NOTHING RETURNING objective_id`,
        [workspaceId, id, head, `effect:${effect}:${head}`],
      );
      return result.rows.length === 1;
    },
    async watch(
      workspaceId: string,
      kind: WaitKind,
      id: string,
      pull: { repositoryId: number; pullRequestId: number; number: number; headSha: string },
    ) {
      await pool.query(
        `WITH expired AS (DELETE FROM app.event_waits WHERE expires_at<=clock_timestamp())
        INSERT INTO app.event_waits(workspace_id,kind,objective_id,provider,resource,revision,expires_at)
        VALUES($1,$2,$3,'github',$4,$5,clock_timestamp()+interval '7 days')
        ON CONFLICT(workspace_id,kind,objective_id) DO NOTHING`,
        [workspaceId, kind, id, `${pull.repositoryId}:${pull.number}:${pull.pullRequestId}`, pull.headSha],
      );
    },
    async remove(workspaceId: string, kind: WaitKind, id: string) {
      await pool.query('DELETE FROM app.event_waits WHERE workspace_id=$1 AND kind=$2 AND objective_id=$3', [
        workspaceId,
        kind,
        id,
      ]);
    },
  };
}

async function wakePulls(
  pool: Client,
  wake: Wake,
  event: string,
  deliveryId: string,
  body: z.infer<typeof deliverySchema>,
) {
  const isCheck = event === 'check_run' || event === 'check_suite';
  if (!isCheck && !['pull_request', 'pull_request_review', 'pull_request_review_comment'].includes(event)) return;
  const entry = object(body[event]);
  const raw = isCheck ? z.tuple([z.unknown()]).safeParse(entry.pull_requests).data?.[0] : body.pull_request;
  const pull = target.extend({ id: positiveId }).safeParse(raw).data;
  if (!pull || pull.base.repo.id !== body.repository.id || (isCheck && entry.head_sha !== pull.head.sha)) return;
  const claims = await pool.query(
    `INSERT INTO app.event_wait_deliveries(workspace_id,kind,objective_id,delivery_id)
    SELECT workspace_id,kind,objective_id,$1 FROM app.event_waits WHERE provider='github' AND resource=$2
    AND ($3::text IS NULL OR revision=$3) AND expires_at>clock_timestamp()
    ON CONFLICT DO NOTHING RETURNING workspace_id,kind,objective_id`,
    [deliveryId, `${body.repository.id}:${pull.number}:${pull.id}`, isCheck ? pull.head.sha : null],
  );
  const rows = z
    .array(z.object({ workspace_id: z.uuid(), kind: z.enum(['task', 'chat']), objective_id: z.uuid() }))
    .parse(claims.rows);
  const results = await Promise.allSettled(
    rows.map(async row => {
      try {
        await wake(`${row.kind === 'task' ? 'task-' : ''}coding-run-v1-${row.workspace_id}-${row.objective_id}`);
      } catch (error) {
        await pool.query(
          'DELETE FROM app.event_wait_deliveries WHERE workspace_id=$1 AND kind=$2 AND objective_id=$3 AND delivery_id=$4',
          [row.workspace_id, row.kind, row.objective_id, deliveryId],
        );
        throw error;
      }
    }),
  );
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

export function createGitHubWorkflowFanOut(pool: Pool, runtime: Runtime, wake?: Wake) {
  const fanOut = createWorkflowDelivery(pool, runtime);
  return async (delivery: { event: string; deliveryId: string; body: unknown }) => {
    const body = deliverySchema.safeParse(delivery.body);
    if (!wake || !body.success) return fanOut(delivery);
    if ((delivery.event === 'check_run' || delivery.event === 'check_suite') && body.data.action !== 'completed')
      return;
    await Promise.all([fanOut(delivery), wakePulls(pool, wake, delivery.event, delivery.deliveryId, body.data)]);
  };
}

function createWorkflowDelivery(pool: Pool, runtime: Runtime) {
  return async (delivery: { event: string; deliveryId: string; body: unknown }) => {
    if (!Object.hasOwn(githubTriggerEvents, delivery.event)) return;
    const event = delivery.event as GitHubTriggerEvent;
    const body = deliverySchema.safeParse(delivery.body);
    if (!body.success) return;
    const repositoryId = String(body.data.repository.id),
      ownerId = body.data.repository.owner ? String(body.data.repository.owner.id) : '',
      action = body.data.action ?? '';
    if (
      event === 'check_run' ||
      event === 'check_suite' ||
      event === 'pull_request_review' ||
      event === 'pull_request_review_comment'
    ) {
      const actions: readonly string[] = githubTriggerEvents[event];
      if (!actions.includes(action)) return;
    }
    const subscriptions = z.array(subscriptionSchema).parse(
      (
        await pool.query(
          `WITH matched AS (
            SELECT workspace_id,workflow_id,trigger_id FROM app.github_workflow_subscription_repositories WHERE repository_id=$1
            UNION SELECT workspace_id,workflow_id,trigger_id FROM app.github_workflow_subscriptions
              WHERE include_future AND organization_id=$2
          )
          SELECT DISTINCT s.workspace_id,s.workflow_id,s.revision,s.generation
          FROM matched m JOIN app.github_workflow_subscriptions s USING (workspace_id,workflow_id,trigger_id)
          WHERE EXISTS (SELECT 1 FROM jsonb_array_elements(s.events) e
            WHERE e->>'event'=$3 AND (NOT e ? 'actions' OR e->'actions' ? $4::text))
          ORDER BY s.workspace_id,s.workflow_id LIMIT $5`,
          [repositoryId, ownerId, event, action, fanOutLimit],
        )
      ).rows,
    );
    if (!subscriptions.length) return;
    const input = githubWorkflowPayload(event, body.data);
    if (!input) return;
    const payload = JSON.stringify(payloadSchema.parse(input));
    const observedWorkspaces = new Set<string>();
    const failures: unknown[] = [];
    for (const subscription of subscriptions) {
      try {
        const shouldObserve = !observedWorkspaces.has(subscription.workspace_id);
        const stopped = await runtime.transaction(subscription.workspace_id, workflowCompatibility, async tx => {
          const workflows = qualified(tx.schema, 'tf_workflows');
          const revisions = qualified(tx.schema, 'tf_workflow_revisions');
          const triggers = qualified(tx.schema, 'tf_workflow_triggers');
          const events = qualified(tx.schema, 'tf_provider_events');
          const repositories = qualified(tx.schema, 'tf_knowledge_github_repositories');
          if (shouldObserve) await observeGitHubHandles(tx, body.data);
          if (ownerId)
            await tx.client.query(
              `UPDATE ${repositories} r SET owner_id=$2 FROM (
                SELECT source_id FROM ${repositories} WHERE repository_id=$1 AND owner_id IS NULL
                ORDER BY source_id FOR UPDATE SKIP LOCKED
              ) c WHERE r.source_id=c.source_id AND r.repository_id=$1`,
              [repositoryId, ownerId],
            );
          await tx.client.query(
            `INSERT INTO ${events} (workflow_id,revision,trigger_id,fired_trigger_ids,event_key,payload,github_repository_id)
            SELECT w.id,w.active_revision,m.ids[1],m.ids,$3,$4,$6 FROM ${workflows} w
            JOIN ${revisions} d ON d.workflow_id=w.id AND d.id=w.active_revision
            CROSS JOIN LATERAL (
              SELECT array_agg(t.value->>'id' ORDER BY t.ordinality) AS ids
              FROM jsonb_array_elements(d.definition->'triggers') WITH ORDINALITY t
              JOIN ${triggers} s ON s.workflow_id=w.id AND s.trigger_id=t.value->>'id' AND s.enabled
              WHERE ${triggerMatches('t.value', '$6', '$7', '$8', '$9::text')}
            ) m
            WHERE w.id=$1 AND w.enabled AND w.active_revision=$2 AND m.ids IS NOT NULL
              -- A redelivery is the same event even when a trigger switch changed which trigger would queue it.
              AND NOT EXISTS (SELECT 1 FROM ${events} e WHERE e.workflow_id=$1 AND e.revision=$2 AND e.event_key=$3)
              AND (SELECT count(*) FROM ${events} e WHERE e.workflow_id=$1 AND e.revision=$2 AND NOT e.admitted)<$5
            ON CONFLICT DO NOTHING`,
            [
              subscription.workflow_id,
              subscription.revision,
              delivery.deliveryId,
              payload,
              pendingLimit,
              repositoryId,
              ownerId,
              event,
              action,
            ],
          );
          const workflow = z
            .object({ live: z.boolean(), generation: z.number().int() })
            .optional()
            .parse(
              (
                await tx.client.query(
                  `SELECT (enabled AND active_revision=$2) AS live,generation FROM ${workflows} WHERE id=$1`,
                  [subscription.workflow_id, subscription.revision],
                )
              ).rows[0],
            );
          return !workflow || (!workflow.live && workflow.generation >= subscription.generation);
        });
        if (shouldObserve) observedWorkspaces.add(subscription.workspace_id);
        if (stopped)
          await pool.query(
            'DELETE FROM app.github_workflow_subscriptions WHERE workspace_id=$1 AND workflow_id=$2 AND generation=$3',
            [subscription.workspace_id, subscription.workflow_id, subscription.generation],
          );
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'GitHub event did not reach every subscribed workflow');
  };
}

const object = (value: unknown): Json =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {};
const number = (value: unknown) => (typeof value === 'number' ? value : null);
const flag = (value: unknown) => (typeof value === 'boolean' ? value : null);
function text(value: unknown, max = 512) {
  if (typeof value !== 'string') return null;
  const clean = value
    .replace(/\0/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '�');
  return Array.from(clean).slice(0, max).join('');
}

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const positiveId = z.number().int().positive();
const target = z.object({
  id: positiveId.optional(),
  number: positiveId,
  base: z.object({ repo: z.object({ id: positiveId }) }),
  head: z.object({ sha }),
});
const completedCheck = z.object({
  id: positiveId,
  head_sha: sha,
  conclusion: z.string().regex(/^[a-z_]{1,40}$/),
  pull_requests: z.tuple([target]),
});
const reviewEntry = z.object({ id: positiveId, commit_id: sha.nullish(), in_reply_to_id: positiveId.nullish() });

export function githubWorkflowPayload(event: GitHubTriggerEvent, body: Json) {
  const base = {
    event,
    action: text(body.action, 64),
    repository: text(object(body.repository).full_name, 140),
    repositoryPrivate: flag(object(body.repository).private),
    sender: text(object(body.sender).login, 64),
    senderUrl: text(object(body.sender).html_url),
  };
  switch (event) {
    case 'check_run':
    case 'check_suite': {
      const parsed = completedCheck.safeParse(body[event]);
      if (!parsed.success) return null;
      const check = parsed.data;
      const [pull] = check.pull_requests;
      if (pull.base.repo.id !== object(body.repository).id || pull.head.sha !== check.head_sha) return null;
      return {
        ...base,
        pullRequest: {
          number: pull.number,
          headSha: pull.head.sha,
          repositoryId: pull.base.repo.id,
          pullRequestId: pull.id ?? null,
        },
        check: { id: check.id, conclusion: check.conclusion, name: text(object(body[event]).name) },
      };
    }
    case 'pull_request_review':
    case 'pull_request_review_comment': {
      const pull = target.safeParse(body.pull_request);
      const isReview = event === 'pull_request_review';
      const raw = object(isReview ? body.review : body.comment);
      const entry = reviewEntry.safeParse(raw);
      if (!pull.success || pull.data.base.repo.id !== object(body.repository).id || !entry.success) return null;
      const detail = {
        id: entry.data.id,
        commitSha: entry.data.commit_id ?? null,
        url: text(raw.html_url),
        body: text(raw.body, 4000),
      };
      return {
        ...base,
        pullRequest: {
          number: pull.data.number,
          headSha: pull.data.head.sha,
          repositoryId: pull.data.base.repo.id,
          pullRequestId: pull.data.id ?? null,
        },
        ...(isReview
          ? { review: { ...detail, state: text(raw.state, 32) } }
          : { comment: { ...detail, replyToId: entry.data.in_reply_to_id ?? null } }),
      };
    }
    case 'star':
      return { ...base, starredAt: text(body.starred_at, 64), stars: number(object(body.repository).stargazers_count) };
    case 'watch':
      return { ...base, stars: number(object(body.repository).stargazers_count) };
    case 'issues': {
      const issue = object(body.issue);
      return {
        ...base,
        issue: {
          number: number(issue.number),
          title: text(issue.title),
          url: text(issue.html_url),
          state: text(issue.state, 32),
          body: text(issue.body, 4000),
        },
      };
    }
    case 'issue_comment': {
      const issue = object(body.issue);
      const comment = object(body.comment);
      return {
        ...base,
        issue: {
          number: number(issue.number),
          title: text(issue.title),
          url: text(issue.html_url),
          pullRequest: issue.pull_request !== undefined,
        },
        comment: { url: text(comment.html_url), body: text(comment.body, 4000) },
      };
    }
    case 'pull_request': {
      const pull = object(body.pull_request);
      return {
        ...base,
        pullRequest: {
          number: number(pull.number),
          repositoryId: number(object(body.repository).id),
          pullRequestId: number(pull.id),
          title: text(pull.title),
          url: text(pull.html_url),
          state: text(pull.state, 32),
          draft: flag(pull.draft),
          merged: flag(pull.merged),
          body: text(pull.body, 4000),
          base: text(object(pull.base).ref, 256),
          head: text(object(pull.head).ref, 256),
          headSha: text(object(pull.head).sha, 40),
        },
      };
    }
    case 'push': {
      const head = object(body.head_commit);
      return {
        ...base,
        ref: text(body.ref, 256),
        before: text(body.before, 64),
        after: text(body.after, 64),
        compare: text(body.compare),
        commits: Array.isArray(body.commits) ? body.commits.length : null,
        headCommit:
          body.head_commit === null || body.head_commit === undefined
            ? null
            : { id: text(head.id, 64), message: text(head.message, 4000), url: text(head.url) },
      };
    }
    case 'release': {
      const release = object(body.release);
      return {
        ...base,
        release: {
          tagName: text(release.tag_name, 256),
          name: text(release.name),
          url: text(release.html_url),
          prerelease: flag(release.prerelease),
          draft: flag(release.draft),
          body: text(release.body, 4000),
        },
      };
    }
  }
}
