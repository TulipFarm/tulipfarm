import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { test } from 'node:test';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { workspaceTableMigrations } from '../../workspaces/src/table-migrations.ts';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { createWorkflows } from '../src/service.ts';
import { createGitHubSubscriptions, createGitHubWorkflowFanOut, createPullWaits } from '../src/github-triggers.ts';
import { activate, switchTrigger } from './commands.fixture.ts';

const migration = name => readFile(new URL(`../../../apps/database/migrations/${name}`, import.meta.url), 'utf8');

test(
  'a GitHub trigger subscribes on activation, starts runs from matching deliveries and unsubscribes on disable',
  { timeout: 120000 },
  async () => {
    const db = await fixture();
    let runtime;
    try {
      await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await migration('0001_baseline.sql')}
${await migration('0008_github_workflow_subscriptions.sql')}
${await migration('0009_github_workflow_trigger_subscriptions.sql')}`);
      const w = await db.create(await workspaceTableMigrations());
      const table = name => qualified(w.names.schema, name);
      runtime = createWorkspaceRuntime({
        replicaCount: 1,
        reservedConnections: 2,
        databaseConnectionBudget: 20,
        resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
      });
      const pool = {
        query: (...args) => db.platform.query(...args),
        connect: async () => ({ query: (...args) => db.platform.query(...args), release() {} }),
      };
      const jobs = [];
      const service = createWorkflows(runtime, {
        githubSubscriptions: createGitHubSubscriptions(pool),
        codingRuns: {
          start: async (...args) => {
            jobs.push(args);
          },
        },
      });
      const fanOut = createGitHubWorkflowFanOut(db.platform, runtime);
      await db.platform.query(await migration('0028_event_waits.sql'));
      await db.platform.query(await migration('0030_event_wait_routines.sql'));
      {
        const waits = createPullWaits(pool);
        const runs = [randomUUID(), randomUUID()];
        const signals = [];
        const notify = createGitHubWorkflowFanOut(db.platform, runtime, async id => signals.push(id));
        const target = { repositoryId: 42, pullRequestId: 99, number: 7, headSha: 'a'.repeat(40) };
        await waits.watch(w.id, 'chat', runs[0], target);
        await waits.watch(w.id, 'task', runs[1], target);
        assert.equal(await waits.claim(w.id, runs[1], 'merge', target.headSha), true);
        assert.equal(await waits.claim(w.id, runs[1], 'merge', target.headSha), false);
        assert.equal(await waits.claim(w.id, runs[1], 'repair', 'b'.repeat(40)), false);
        const pull = { id: 99, number: 7, head: { sha: target.headSha }, base: { repo: { id: 42 } } };
        const event = {
          event: 'pull_request',
          deliveryId: randomUUID(),
          body: { repository: { id: 42 }, action: 'closed', pull_request: pull },
        };
        await notify({ ...event, body: { ...event.body, repository: { id: 7 } } });
        await notify({ ...event, body: { ...event.body, pull_request: { ...pull, id: 91 } } });
        assert.deepEqual(signals, []);
        await Promise.all([notify(event), notify(event)]);
        assert.deepEqual(signals.sort(), [`coding-run-v1-${w.id}-${runs[0]}`, `task-coding-run-v1-${w.id}-${runs[1]}`]);
        await waits.remove(w.id, 'task', runs[1]);
        const check = {
          event: 'check_run',
          deliveryId: randomUUID(),
          body: {
            action: 'completed',
            repository: { id: 42 },
            check_run: { id: 35, conclusion: 'failure', head_sha: target.headSha, pull_requests: [pull] },
          },
        };
        await notify({
          ...check,
          body: { ...check.body, check_run: { ...check.body.check_run, head_sha: 'b'.repeat(40) } },
        });
        assert.equal(signals.length, 2);
        await notify(check);
        assert.equal(signals.length, 3);
        assert.equal(signals[2], signals[0]);
        await waits.remove(w.id, 'chat', runs[0]);
      }
      const id = randomUUID(),
        revision = randomUUID();
      const reviewEvents = [
        { event: 'check_run', actions: ['completed'] },
        { event: 'check_suite', actions: ['completed'] },
        { event: 'pull_request_review', actions: ['submitted'] },
        { event: 'pull_request_review_comment', actions: ['created'] },
      ];
      const definition = {
        version: 1,
        name: 'Stars',
        triggers: [
          { id: 'github', kind: 'github', repositories: ['42'], events: [{ event: 'star', actions: ['created'] }] },
          { id: 'stars', kind: 'github', repositories: ['42'], events: [{ event: 'star' }] },
          { id: 'review', kind: 'github', repositories: ['42'], events: reviewEvents },
        ],
        steps: [
          {
            id: 'fix',
            kind: 'coding',
            agent: 'claude-code',
            repository: { kind: 'input', path: ['repository'] },
            prompt: { kind: 'literal', value: 'Fix the failing check' },
          },
          {
            id: 'followup',
            kind: 'delay',
            seconds: 300,
            resumeOn: { trigger: 'review', fromStep: 'fix', match: [['pullRequest', 'number']] },
          },
        ],
      };
      const star = (deliveryId, action = 'created', login = 'octocat') =>
        fanOut({
          event: 'star',
          deliveryId,
          body: { action, repository: { id: 42, full_name: 'acme/app' }, sender: { login } },
        });
      const subscriptions = async () =>
        (
          await db.platform.query(
            `SELECT s.trigger_id,s.events,ARRAY(SELECT r.repository_id FROM app.github_workflow_subscription_repositories r
              WHERE (r.workspace_id,r.workflow_id,r.trigger_id)=(s.workspace_id,s.workflow_id,s.trigger_id)) AS repositories
            FROM app.github_workflow_subscriptions s WHERE s.workflow_id=$1 ORDER BY s.trigger_id`,
            [id],
          )
        ).rows;
      const events = async () =>
        (
          await db.platform.query(
            `SELECT event_key,payload->>'sender' AS sender,fired_trigger_ids FROM ${table('tf_provider_events')} WHERE workflow_id=$1 ORDER BY event_key`,
            [id],
          )
        ).rows;

      await assert.rejects(
        service.save(w.id, w.userId, id, { revision, expectedRevision: null, definition }),
        /github-repository-not-connected/,
        'a repository the user has not connected in Knowledge cannot be named',
      );
      const source = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_knowledge_sources')} (id,provider,account_namespace,selection,owner_membership_id) VALUES ($1,'github','acme','repos',$2)`,
        [source, w.membershipId],
      );
      await db.platform.query(
        `INSERT INTO ${table('tf_knowledge_github_sources')} (source_id,binding,selection,title,fingerprint,cursor) VALUES ($1,'{}','{}','Acme','f','{}')`,
        [source],
      );
      await db.platform.query(`INSERT INTO ${table('tf_knowledge_github_members')} VALUES ($1,$2)`, [
        source,
        w.membershipId,
      ]);
      await db.platform.query(
        `INSERT INTO ${table('tf_knowledge_github_repositories')} (source_id,repository_id,full_name,visibility,title) VALUES ($1,'42','acme/app','public','App')`,
        [source],
      );
      assert.deepEqual(await service.githubRepositories(w.id, w.userId), [
        { repositoryId: '42', fullName: 'acme/app', ownerId: null },
      ]);

      await service.save(w.id, w.userId, id, { revision, expectedRevision: null, definition });
      await service.sponsorship(w.id, w.userId, id, {
        sponsorMembershipId: w.membershipId,
        historyAudience: [w.membershipId],
      });
      await activate(service, w.id, w.userId, id, revision, true);
      assert.deepEqual(await subscriptions(), [
        { trigger_id: 'github', events: [{ event: 'star', actions: ['created'] }], repositories: ['42'] },
        { trigger_id: 'review', events: reviewEvents, repositories: ['42'] },
        { trigger_id: 'stars', events: [{ event: 'star' }], repositories: ['42'] },
      ]);

      await switchTrigger(service, w.id, w.userId, id, 'stars', false);
      await star('d-deleted', 'deleted');
      await fanOut({ event: 'watch', deliveryId: 'd-watch', body: { action: 'started', repository: { id: 42 } } });
      await fanOut({
        event: 'star',
        deliveryId: 'd-other-repo',
        body: { action: 'created', repository: { id: 7 }, sender: { login: 'x' } },
      });
      assert.deepEqual(await events(), [], 'another action, event or repository does not reach the workflow');
      await star('d-1');
      await star('d-1');
      assert.deepEqual(
        await events(),
        [{ event_key: 'd-1', sender: 'octocat', fired_trigger_ids: ['github'] }],
        'a redelivery is queued once',
      );
      await service.due(w.id);
      assert.deepEqual(
        (await service.history(w.id, w.userId, id).then(page => page.runs)).map(run => run.input.sender),
        ['octocat'],
      );
      await switchTrigger(service, w.id, w.userId, id, 'stars', true);
      await switchTrigger(service, w.id, w.userId, id, 'github', false);
      await star('d-1');
      assert.deepEqual(
        (await events()).map(event => event.event_key),
        ['d-1'],
        'a redelivery stays one event when a trigger switch changes which trigger matches it',
      );

      const sha = 'a'.repeat(40);
      const pull = { number: 9, base: { repo: { id: 42 } }, head: { sha } };
      for (const { event, actions } of reviewEvents) {
        const body = {
          action: actions[0],
          repository: { id: 42, full_name: 'acme/app' },
          pull_request: pull,
          review: { id: 71, state: 'approved', commit_id: sha },
          comment: { id: 72, in_reply_to_id: 70, commit_id: sha, body: 'Fixed' },
          [event]: {
            id: 73,
            head_sha: sha,
            conclusion: 'failure',
            pull_requests: [pull],
            output: { text: 'not exported' },
          },
        };
        if (event.startsWith('check_')) {
          await fanOut({
            event,
            deliveryId: `wrong-${event}`,
            body: { ...body, [event]: { ...body[event], head_sha: 'b'.repeat(40) } },
          });
        }
        await fanOut({ event, deliveryId: event, body });
        await fanOut({ event, deliveryId: event, body });
      }
      const queued = (
        await db.platform.query(
          `SELECT payload FROM ${table('tf_provider_events')} WHERE workflow_id=$1 AND fired_trigger_ids=ARRAY['review']`,
          [id],
        )
      ).rows.map(row => row.payload);
      assert.equal(queued.length, 4);
      assert.doesNotMatch(JSON.stringify(queued), /not exported/);
      for (const { event } of reviewEvents) {
        const input = queued.find(item => item.event === event);
        assert.equal(input.pullRequest.number, 9);
        assert.equal(input.pullRequest.headSha, sha);
        if (event.startsWith('check_')) assert.equal(input.check.conclusion, 'failure');
        if (event === 'pull_request_review') assert.equal(input.review.state, 'approved');
        if (event === 'pull_request_review_comment') assert.equal(input.comment.replyToId, 70);
      }
      await service.due(w.id);
      const started = (await service.history(w.id, w.userId, id)).runs.map(run => run.input.event);
      assert.deepEqual(started.sort(), ['star', ...reviewEvents.map(item => item.event)].sort());
      const original = (await service.history(w.id, w.userId, id)).runs.find(run => run.input.event === 'check_run');
      const work = { workspaceId: w.id, runId: original.id };
      assert.equal((await service.activity(work)).kind, 'wait');
      const [, runId, stepId, jobId] = jobs[0];
      assert.equal(runId, original.id);
      assert.equal(
        await service.recordCodingResult(w.id, runId, stepId, jobId, {
          kind: 'completed',
          output: {
            status: 'changed',
            agent: 'claude-code',
            repository: 'acme/app',
            base: 'main',
            branch: 'feature',
            message: 'Fixed',
            files: ['a.txt'],
            diffTruncated: false,
            pullRequest: {
              number: 10,
              url: 'https://github.com/acme/app/pull/10',
              repositoryId: 42,
              pullRequestId: 110,
              headSha: sha,
            },
          },
        }),
        true,
      );
      assert.equal((await service.advance(work)).kind, 'continue');
      assert.equal((await service.advance(work)).kind, 'wait');
      const reply = (number, prId) =>
        fanOut({
          event: 'pull_request_review_comment',
          deliveryId: `reply-${number}-${prId}`,
          body: {
            action: 'created',
            repository: { id: 42, full_name: 'acme/app' },
            pull_request: { ...pull, number, id: prId },
            comment: { id: 85, body: 'Fixed' },
          },
        });
      await reply(9, 109);
      await reply(10, 111);
      await service.due(w.id);
      assert.equal((await service.advance(work)).kind, 'wait');
      await reply(10, 110);
      await reply(10, 110);
      await service.due(w.id);
      assert.equal((await service.advance(work)).kind, 'done');
      assert.equal((await service.history(w.id, w.userId, id)).runs.length, started.length + 2);
      assert.equal(jobs.length, 1);
      await activate(service, w.id, w.userId, id, revision, false);
      for (let tries = 0; (await subscriptions()).length && tries < 50; tries++) await sleep(20);
      assert.deepEqual(await subscriptions(), [], 'disabling removes the subscription');
    } finally {
      await runtime?.close();
      await db.close();
    }
  },
);

test(
  "an account trigger runs on the account's public repositories and shows skipped private ones in history",
  { timeout: 120000 },
  async () => {
    const db = await fixture();
    let runtime;
    try {
      await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await migration('0001_baseline.sql')}
${await migration('0008_github_workflow_subscriptions.sql')}
${await migration('0009_github_workflow_trigger_subscriptions.sql')}`);
      const w = await db.create(await workspaceTableMigrations());
      const table = name => qualified(w.names.schema, name);
      runtime = createWorkspaceRuntime({
        replicaCount: 1,
        reservedConnections: 2,
        databaseConnectionBudget: 20,
        resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
      });
      const pool = {
        query: (...args) => db.platform.query(...args),
        connect: async () => ({ query: (...args) => db.platform.query(...args), release() {} }),
      };
      const service = createWorkflows(runtime, { githubSubscriptions: createGitHubSubscriptions(pool) });
      const fanOut = createGitHubWorkflowFanOut(db.platform, runtime);
      const source = randomUUID();
      await db.platform.query(
        `INSERT INTO ${table('tf_knowledge_sources')} (id,provider,account_namespace,selection,owner_membership_id) VALUES ($1,'github','acme','repos',$2)`,
        [source, w.membershipId],
      );
      await db.platform.query(
        `INSERT INTO ${table('tf_knowledge_github_sources')} (source_id,binding,selection,title,fingerprint,cursor) VALUES ($1,'{}','{}','Acme','f','{}')`,
        [source],
      );
      await db.platform.query(`INSERT INTO ${table('tf_knowledge_github_members')} VALUES ($1,$2)`, [
        source,
        w.membershipId,
      ]);
      await db.platform.query(
        `INSERT INTO ${table('tf_knowledge_github_repositories')} (source_id,repository_id,full_name,visibility,title,owner_id) VALUES ($1,'42','acme/app','public','App','9')`,
        [source],
      );
      const id = randomUUID(),
        revision = randomUUID();
      await service.save(w.id, w.userId, id, {
        revision,
        expectedRevision: null,
        definition: {
          version: 1,
          name: 'Account stars',
          triggers: [
            {
              id: 'github',
              kind: 'github',
              repositories: { organizationId: '9', includeFuture: true },
              events: [{ event: 'star', actions: ['created'] }],
            },
          ],
          steps: [{ id: 'copy', kind: 'transform', fields: { login: { kind: 'input', path: ['sender'] } } }],
        },
      });
      await service.sponsorship(w.id, w.userId, id, {
        sponsorMembershipId: w.membershipId,
        historyAudience: [w.membershipId],
      });
      await activate(service, w.id, w.userId, id, revision, true);
      const star = (deliveryId, repository, login) =>
        fanOut({
          event: 'star',
          deliveryId,
          body: { action: 'created', repository: { ...repository, owner: { id: 9 } }, sender: { login } },
        });
      await star('d-public', { id: 7, full_name: 'acme/site', private: false }, 'public-fan');
      await star('d-private', { id: 8, full_name: 'acme/secret', private: true }, 'private-fan');
      await service.due(w.id);
      const runs = (await service.history(w.id, w.userId, id)).runs;
      assert.deepEqual(
        runs.map(run => [run.input.sender, run.status === 'skipped']).sort(),
        [
          ['private-fan', true],
          ['public-fan', false],
        ],
        'an unconnected public repository of the account runs; a private one is skipped and listed by default',
      );
      assert.equal(runs.find(run => run.status === 'skipped').input.repositoryPrivate, true);
    } finally {
      await runtime?.close();
      await db.close();
    }
  },
);
