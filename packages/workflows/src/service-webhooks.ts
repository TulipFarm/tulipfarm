import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  type WorkflowTransaction,
  workflowMember,
  requireGrant,
  auditWorkflow,
  workflowCompatibility,
} from './authorization.ts';
import {
  isSecretHeader,
  commandSchema,
  webhookKeySchema,
  webhookDeliveryRetention,
  webhookDeliveryLogSchema,
  webhookOutcomeSchema,
  webhookTestSchema,
  definitionSchema,
  idSchema,
  payloadSchema,
  startSchema,
  triggerIdSchema,
  type Trigger,
} from './contracts.ts';
import { administrativeCommand, WorkflowConflict, WorkflowLimitReached } from './commands.ts';
import { canonical } from '@tulipfarm/workflow-snippets/canonical';
import { credentialCipher } from '@tulipfarm/integrations/credentials';
import {
  issueWebhookKey,
  matchWebhookKey,
  storedWebhookKeySchema,
  webhookProof,
  WebhookRejected,
  type StoredWebhookKey,
  type WebhookDelivery,
} from './webhook-keys.ts';
import { bodyAt, deliveryRequestId, sentHeader, webhookSample, type WebhookHeaders } from './webhook-deliveries.ts';
import {
  digest,
  firedBy,
  legacyWebhookTriggerId,
  table,
  utcInstant,
  webhookCleared,
  webhookLog,
  webhookRotation,
  type MemberTransactionRunner,
  type WorkflowAdmit,
  type WorkflowReader,
  type WorkflowRuntime,
  type WorkflowTransactionRunner,
} from './service-helpers.ts';

export function createWorkflowWebhooks(deps: {
  runtime: WorkflowRuntime;
  cipher: ReturnType<typeof credentialCipher>;
  tolerance: number;
  transaction: WorkflowTransactionRunner;
  memberTransaction: MemberTransactionRunner;
  read: WorkflowReader;
  requireUnarchived: (tx: WorkflowTransaction, id: string) => Promise<void>;
  admit: WorkflowAdmit;
}) {
  const { runtime, cipher, tolerance, transaction, memberTransaction, read, requireUnarchived, admit } = deps;
  async function webhookKey(
    workspaceId: string,
    user: string,
    id: string,
    value: unknown,
    triggerId: string = legacyWebhookTriggerId,
  ) {
    const input = webhookKeySchema.parse(value);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user),
          current = await read(tx, id);
        await requireGrant(tx, actor.membershipId, id, 'manage');
        if (
          ![...current.definition.triggers, ...(current.activeTriggers ?? [])].some(
            trigger => trigger.id === triggerId && trigger.kind === 'webhook',
          )
        )
          throw new WorkflowConflict('trigger-not-webhook');
        let key: string | null = null;
        await administrativeCommand(
          tx,
          {
            ...input,
            generation: current.generation,
            membershipId: actor.membershipId,
            operation: 'webhook-key',
            target: current.id,
            request: input,
          },
          async () => {
            await requireUnarchived(tx, id);
            const rotation = webhookRotation(tx);
            if (!rotation && input.mode !== 'bearer') throw new WorkflowConflict('webhook-signing-unavailable');
            let issued;
            try {
              issued = issueWebhookKey(cipher, workspaceId, id, current.generation + 1, input.mode, input.secret);
            } catch {
              throw new WorkflowConflict('webhook-signing-unavailable');
            }
            const bearerDigest = issued.stored.mode === 'bearer' ? issued.stored.digest : null;
            if (!rotation)
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflow_triggers')} SET webhook_digest=$3 WHERE workflow_id=$1 AND trigger_id=$2`,
                [id, triggerId, bearerDigest],
              );
            else {
              const previous =
                input.graceSeconds > 0
                  ? currentKey(
                      (
                        await tx.client.query(
                          `SELECT webhook_digest,webhook_secret FROM ${table(tx, 'tf_workflow_triggers')} WHERE workflow_id=$1 AND trigger_id=$2`,
                          [id, triggerId],
                        )
                      ).rows[0],
                    )
                  : null;
              const secret =
                issued.stored.mode !== 'bearer'
                  ? { mode: issued.stored.mode, generation: issued.stored.generation, envelope: issued.stored.envelope }
                  : null;
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflow_triggers')} SET webhook_digest=$2,webhook_secret=$3,webhook_previous=$4,webhook_previous_expires_at=CASE WHEN $4::jsonb IS NULL THEN NULL ELSE clock_timestamp()+$5*interval '1 second' END WHERE workflow_id=$1 AND trigger_id=$6`,
                [
                  id,
                  bearerDigest,
                  secret && JSON.stringify(secret),
                  previous && JSON.stringify(previous),
                  input.graceSeconds,
                  triggerId,
                ],
              );
            }
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflows')} SET generation=generation+1 WHERE id=$1`, [id]);
            key = issued.key;
            await auditWorkflow(tx, actor.membershipId, 'workflow.webhook.rotate', id);
          },
        );
        return { workflow: await read(tx, id, actor.membershipId), key };
      },
      'write',
    );
  }
  async function revokePreviousWebhookKey(
    workspaceId: string,
    user: string,
    id: string,
    value: unknown,
    triggerId: string = legacyWebhookTriggerId,
  ) {
    const input = commandSchema.parse(value);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user),
          current = await read(tx, id);
        await requireGrant(tx, actor.membershipId, id, 'manage');
        if (!webhookRotation(tx)) throw new WorkflowConflict('webhook-signing-unavailable');
        await administrativeCommand(
          tx,
          {
            ...input,
            generation: current.generation,
            membershipId: actor.membershipId,
            operation: 'webhook-key-revoke',
            target: current.id,
            request: input,
          },
          async () => {
            await requireUnarchived(tx, id);
            const revoked = await tx.client.query(
              `UPDATE ${table(tx, 'tf_workflow_triggers')} SET webhook_previous=NULL,webhook_previous_expires_at=NULL WHERE workflow_id=$1 AND trigger_id=$2 AND webhook_previous_expires_at>clock_timestamp()`,
              [id, triggerId],
            );
            if (!revoked.rowCount) return;
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflows')} SET generation=generation+1 WHERE id=$1`, [id]);
            await auditWorkflow(tx, actor.membershipId, 'workflow.webhook.revoke', id);
          },
        );
        return read(tx, id, actor.membershipId);
      },
      'write',
    );
  }
  function currentKey(
    row: { webhook_digest: string | null; webhook_secret: unknown } | undefined,
  ): StoredWebhookKey | null {
    if (row?.webhook_digest) return { mode: 'bearer', digest: z.string().parse(row.webhook_digest) };
    if (row?.webhook_secret) {
      const secret = z.record(z.string(), z.unknown()).parse(row.webhook_secret);
      return storedWebhookKeySchema.parse({ mode: secret.mode ?? 'signed', ...secret });
    }
    return null;
  }
  async function webhookTarget(tx: WorkflowTransaction, id: string, triggerId: string) {
    const alias = (
      await tx.client.query(
        `SELECT workflow_id,trigger_id FROM ${table(tx, 'tf_workflow_webhook_aliases')} WHERE old_workflow_id=$1`,
        [idSchema.parse(id)],
      )
    ).rows[0];
    return alias
      ? { id: idSchema.parse(alias.workflow_id), triggerId: z.string().parse(alias.trigger_id) }
      : { id, triggerId };
  }
  async function moveWebhookTrigger(
    tx: WorkflowTransaction,
    workspaceId: string,
    move: {
      from: { workflowId: string; triggerId: string };
      to: { workflowId: string; triggerId: string };
      alias: boolean;
    },
  ) {
    const from = {
        workflowId: idSchema.parse(move.from.workflowId),
        triggerId: triggerIdSchema.parse(move.from.triggerId),
      },
      to = { workflowId: idSchema.parse(move.to.workflowId), triggerId: triggerIdSchema.parse(move.to.triggerId) };
    const triggers = table(tx, 'tf_workflow_triggers');
    const source = (
      await tx.client.query(
        `SELECT webhook_digest,webhook_secret,webhook_previous,webhook_previous_expires_at FROM ${triggers} WHERE workflow_id=$1 AND trigger_id=$2 FOR UPDATE`,
        [from.workflowId, from.triggerId],
      )
    ).rows[0];
    const target = await tx.client.query(
      `SELECT kind FROM ${triggers} WHERE workflow_id=$1 AND trigger_id=$2 FOR UPDATE`,
      [to.workflowId, to.triggerId],
    );
    if (!source || target.rows[0]?.kind !== 'webhook') throw new WorkflowConflict('trigger-not-webhook');
    const reseal = (value: unknown) => {
      if (value === null || value === undefined) return null;
      const stored = storedWebhookKeySchema.parse(
        'mode' in z.record(z.string(), z.unknown()).parse(value) ? value : { mode: 'signed', ...(value as object) },
      );
      if (stored.mode === 'bearer') return stored;
      const key = cipher.decrypt(workspaceId, from.workflowId, stored.generation, stored.envelope, 'workflow-webhook');
      return {
        ...stored,
        envelope: cipher.encrypt(workspaceId, to.workflowId, stored.generation, key, 'workflow-webhook'),
      };
    };
    await tx.client.query(
      `UPDATE ${triggers} SET webhook_digest=$3,webhook_secret=$4,webhook_previous=$5,webhook_previous_expires_at=$6 WHERE workflow_id=$1 AND trigger_id=$2`,
      [
        to.workflowId,
        to.triggerId,
        source.webhook_digest,
        source.webhook_secret === null ? null : JSON.stringify(reseal(source.webhook_secret)),
        source.webhook_previous === null ? null : JSON.stringify(reseal(source.webhook_previous)),
        source.webhook_previous_expires_at,
      ],
    );
    await tx.client.query(`UPDATE ${triggers} SET ${webhookCleared(tx)} WHERE workflow_id=$1 AND trigger_id=$2`, [
      from.workflowId,
      from.triggerId,
    ]);
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflow_webhook_deliveries')} SET workflow_id=$3,trigger_id=$4 WHERE workflow_id=$1 AND trigger_id=$2`,
      [from.workflowId, from.triggerId, to.workflowId, to.triggerId],
    );
    const signatures = table(tx, 'tf_workflow_webhook_signatures');
    await tx.client.query(
      `INSERT INTO ${signatures} (workflow_id,trigger_id,signature,received_at) SELECT $3,$4,signature,received_at FROM ${signatures} WHERE workflow_id=$1 AND trigger_id=$2 ON CONFLICT DO NOTHING`,
      [from.workflowId, from.triggerId, to.workflowId, to.triggerId],
    );
    await tx.client.query(`DELETE FROM ${signatures} WHERE workflow_id=$1 AND trigger_id=$2`, [
      from.workflowId,
      from.triggerId,
    ]);
    if (move.alias)
      await tx.client.query(
        `INSERT INTO ${table(tx, 'tf_workflow_webhook_aliases')} (old_workflow_id,workflow_id,trigger_id) VALUES ($1,$2,$3) ON CONFLICT (old_workflow_id) DO UPDATE SET workflow_id=EXCLUDED.workflow_id,trigger_id=EXCLUDED.trigger_id`,
        [from.workflowId, to.workflowId, to.triggerId],
      );
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflow_webhook_aliases')} SET workflow_id=$3,trigger_id=$4 WHERE workflow_id=$1 AND trigger_id=$2`,
      [from.workflowId, from.triggerId, to.workflowId, to.triggerId],
    );
  }
  async function activeWebhook(tx: WorkflowTransaction, id: string, triggerId: string) {
    const row = (
      await tx.client.query(
        `SELECT t.enabled,t.webhook_digest,t.webhook_secret,CASE WHEN t.webhook_previous_expires_at>clock_timestamp() THEN t.webhook_previous END AS webhook_previous,extract(epoch FROM clock_timestamp())::float8 AS now,r.definition FROM ${table(tx, 'tf_workflows')} w JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision JOIN ${table(tx, 'tf_workflow_triggers')} t ON t.workflow_id=w.id AND t.trigger_id=$2 WHERE w.id=$1 AND w.enabled`,
        [idSchema.parse(id), triggerIdSchema.parse(triggerId)],
      )
    ).rows[0];
    if (!row) return null;
    const { triggers, steps } = definitionSchema.parse(row.definition);
    const trigger = triggers.find(item => item.id === triggerId);
    return trigger?.kind === 'webhook' ? { row, trigger, steps, enabled: row.enabled === true } : null;
  }
  async function webhook(
    workspaceId: string,
    id: string,
    delivery: WebhookDelivery,
    triggerId: string = legacyWebhookTriggerId,
  ) {
    const proofs = webhookProof(delivery);
    if (!proofs.length) throw new WebhookRejected('key-missing');
    const outcome = await transaction(
      workspaceId,
      async tx => {
        if (!triggerIdSchema.safeParse(triggerId).success) throw new WebhookRejected('workflow-inactive');
        ({ id, triggerId } = await webhookTarget(tx, id, triggerId));
        const active = await activeWebhook(tx, id, triggerId);
        if (!active) throw new WebhookRejected('workflow-inactive');
        if (!active.enabled) throw new WebhookRejected('trigger-disabled');
        const { row, trigger } = active;
        const keys = [
          currentKey(row),
          row.webhook_previous ? storedWebhookKeySchema.parse(row.webhook_previous) : null,
        ].filter(key => key !== null);
        const proof = matchWebhookKey(cipher, workspaceId, id, keys, proofs);
        if (!proof) throw new WebhookRejected('key-rejected');
        if (proof.kind === 'signed' || proof.kind === 'stripe') {
          if (Math.abs(z.number().parse(row.now) - proof.timestamp) > tolerance)
            throw new WorkflowConflict('webhook-signature-expired');
          await tx.client.query(
            `DELETE FROM ${table(tx, 'tf_workflow_webhook_signatures')} WHERE workflow_id=$1 AND received_at<clock_timestamp()-$2*interval '1 second'`,
            [id, tolerance * 2],
          );
          const recorded = await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_workflow_webhook_signatures')} (workflow_id,trigger_id,signature) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
            [id, triggerId, proof.signature],
          );
          if (recorded.rowCount !== 1) throw new WorkflowConflict('webhook-signature-replayed');
          await tx.client.query('SAVEPOINT webhook_admission');
          try {
            return { run: await receive(tx, id, trigger, delivery.body, delivery.headers) };
          } catch (failure) {
            if (
              failure instanceof WorkflowLimitReached ||
              !(failure instanceof WorkflowConflict || failure instanceof z.ZodError)
            )
              throw failure;
            await tx.client.query('ROLLBACK TO SAVEPOINT webhook_admission');
            return { failure };
          }
        }
        return { run: await receive(tx, id, trigger, delivery.body, delivery.headers) };
      },
      'write',
    );
    if ('failure' in outcome) throw outcome.failure;
    return outcome.run;
  }
  async function receive(
    tx: WorkflowTransaction,
    id: string,
    trigger: Extract<Trigger, { kind: 'webhook' }>,
    value: unknown,
    headers: WebhookHeaders,
  ) {
    if (!trigger.payload) {
      const input = startSchema.parse(value);
      return admit(tx, id, `webhook:${trigger.id}:${input.requestId}`, input.input, null, firedBy([trigger.id]));
    }
    const body = payloadSchema.parse(value),
      { dedupe } = trigger.payload;
    const copied = trigger.payload.headers?.length
      ? Object.fromEntries(
          trigger.payload.headers
            .filter(name => !isSecretHeader(name))
            .flatMap(name => {
              const sent = sentHeader(headers, name);
              return sent === undefined ? [] : [[name, sent]];
            }),
        )
      : null;
    const dedupeValue =
      dedupe.source === 'hash'
        ? canonical(body)
        : dedupe.source === 'header'
          ? z.string().min(1).max(512).parse(sentHeader(headers, dedupe.name))
          : canonical(z.union([z.string().min(1).max(512), z.number()]).parse(bodyAt(body, dedupe.path)));
    const input = copied ? payloadSchema.parse({ body, headers: copied }) : body;
    const sentBody = (run: z.infer<typeof payloadSchema>, admittedBy: Trigger | null) =>
      admittedBy?.kind === 'webhook' &&
      admittedBy.payload?.headers?.length &&
      run !== null &&
      typeof run === 'object' &&
      !Array.isArray(run)
        ? run.body
        : run;
    return admit(
      tx,
      id,
      `webhook:${trigger.id}:${dedupe.source}:${digest(canonical([dedupe, dedupeValue]))}`,
      input,
      null,
      firedBy([trigger.id]),
      sentBody,
    );
  }
  async function testWebhook(
    workspaceId: string,
    user: string,
    id: string,
    value: unknown,
    triggerId: string = legacyWebhookTriggerId,
  ) {
    const input = webhookTestSchema.parse(value);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        await requireGrant(tx, actor.membershipId, id, 'manage');
        const active = await activeWebhook(tx, id, triggerId);
        if (!active) throw new WorkflowConflict('workflow-inactive');
        if (!active.enabled) throw new WorkflowConflict('trigger-disabled');
        const sample = webhookSample(active.trigger, input.requestId, active.steps);
        return receive(tx, id, active.trigger, sample.body, sample.headers);
      },
      'write',
    );
  }
  type DeliveryRecord = {
    status: number;
    outcome: string;
    test: boolean;
    runId: string | null;
    bodyBytes: number | null;
  } & ({ requestId: string | null } | { sent: { body: unknown; headers: WebhookHeaders } });
  async function recordWebhookDelivery(
    workspaceId: string,
    id: string,
    record: DeliveryRecord,
    triggerId: string = legacyWebhookTriggerId,
  ) {
    const workflowId = idSchema.parse(id),
      outcome = webhookOutcomeSchema.parse(record.outcome);
    if (!triggerIdSchema.safeParse(triggerId).success) return;
    await runtime.transaction(idSchema.parse(workspaceId), workflowCompatibility, async tx => {
      if (!webhookLog(tx)) return;
      const target = await webhookTarget(tx, workflowId, triggerId);
      const [logId, logTrigger] = [target.id, target.triggerId];
      let requestId: string | null;
      if ('requestId' in record) requestId = record.requestId;
      else {
        const active = (
          await tx.client.query(
            `SELECT r.definition FROM ${table(tx, 'tf_workflows')} w JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision WHERE w.id=$1`,
            [logId],
          )
        ).rows[0];
        requestId = deliveryRequestId(
          (active ? definitionSchema.parse(active.definition).triggers.find(item => item.id === logTrigger) : null) ??
            null,
          record.sent.body,
          record.sent.headers,
        );
      }
      const deliveries = table(tx, 'tf_workflow_webhook_deliveries');
      const inserted = await tx.client.query(
        `INSERT INTO ${deliveries} (id,workflow_id,trigger_id,status,outcome,request_id,body_bytes,run_id,test) SELECT $1,w.id,$9,$3,$4,$5,$6,$7,$8 FROM ${table(tx, 'tf_workflows')} w WHERE w.id=$2`,
        [
          randomUUID(),
          logId,
          record.status,
          outcome,
          requestId,
          record.bodyBytes,
          record.runId,
          record.test,
          logTrigger,
        ],
      );
      if (inserted.rowCount)
        await tx.client.query(
          `DELETE FROM ${deliveries} WHERE workflow_id=$1 AND trigger_id=$4 AND (received_at<clock_timestamp()-$2*interval '1 day' OR id NOT IN (SELECT id FROM ${deliveries} WHERE workflow_id=$1 AND trigger_id=$4 ORDER BY received_at DESC,id DESC LIMIT $3))`,
          [logId, webhookDeliveryRetention.days, webhookDeliveryRetention.count, logTrigger],
        );
    });
  }
  async function webhookDeliveries(
    workspaceId: string,
    user: string,
    id: string,
    triggerId: string = legacyWebhookTriggerId,
  ) {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        await requireGrant(tx, actor.membershipId, id, 'manage');
        if (!webhookLog(tx)) return webhookDeliveryLogSchema.parse({ available: false, deliveries: [] });
        return webhookDeliveryLogSchema.parse({
          available: true,
          deliveries: (
            await tx.client.query(
              `SELECT d.id,${utcInstant('d.received_at')} AS "receivedAt",d.status,d.outcome,CASE WHEN d.run_id IS NULL OR v.visible THEN d.request_id END AS "requestId",d.body_bytes AS "bodyBytes",d.run_id IS NOT NULL AS "runStarted",CASE WHEN v.visible THEN d.run_id END AS "runId",d.test FROM ${table(tx, 'tf_workflow_webhook_deliveries')} d CROSS JOIN LATERAL (SELECT EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_run_audience')} a WHERE a.run_id=d.run_id AND a.membership_id=$2) AS visible) v WHERE d.workflow_id=$1 AND d.trigger_id=$5 AND d.received_at>=clock_timestamp()-$3*interval '1 day' ORDER BY d.received_at DESC,d.id DESC LIMIT $4`,
              [
                idSchema.parse(id),
                actor.membershipId,
                webhookDeliveryRetention.days,
                webhookDeliveryRetention.count,
                triggerIdSchema.parse(triggerId),
              ],
            )
          ).rows,
        });
      },
      'read',
    );
  }

  return {
    webhookKey,
    revokePreviousWebhookKey,
    moveWebhookTrigger,
    webhook,
    testWebhook,
    recordWebhookDelivery,
    webhookDeliveries,
  };
}
