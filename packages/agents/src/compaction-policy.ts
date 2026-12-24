import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, currentMember, type HumanActor, lockAndResolveHuman, uuidSchema } from '@tulipfarm/access';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import {
  compactionDefaults,
  isByokProvider,
  isPlanProvider,
  loadModelCatalog,
  planModelNameFromId,
  planModelOfFamily,
} from '@tulipfarm/config';
import { type EffectiveCompactionPolicy } from '@tulipfarm/conversations/compaction';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { AgentError } from './saved-contracts.ts';
import { agentModelChoices, modelAvailability } from './model-availability.ts';
import {
  compactionPolicyCommandSchema,
  compactionPolicyReceiptSchema,
  compactionPolicySchema,
  sameAsChatModel,
  type CompactionBudgetFamily,
  type CompactionPolicy,
} from './compaction-policy-contracts.ts';
import type { ModelFamilyEligibility } from './model-policy-contracts.ts';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';

const storedSchema = z.object({
  automatic: z.boolean(),
  triggerPercent: z.number().int(),
  targetPercent: z.number().int(),
  modelFamilyId: z.string(),
  fallbackFamilyId: z.string().nullable(),
  outputPrompt: z.string().nullable(),
  revision: z.number().int(),
  editorMembershipId: z.uuid(),
  updatedAt: z.date(),
});

async function stored(tx: AgentTransaction, lock = false) {
  const row = (
    await tx.client
      .query(`SELECT automatic, trigger_percent AS "triggerPercent", target_percent AS "targetPercent", model_family_id AS "modelFamilyId",
    fallback_family_id AS "fallbackFamilyId", output_prompt AS "outputPrompt", revision, editor_membership_id AS "editorMembershipId", updated_at AS "updatedAt"
    FROM ${relation(tx, 'tf_compaction_policy')} ${lock ? 'FOR UPDATE' : ''}`)
  ).rows[0];
  return row ? storedSchema.parse(row) : null;
}

function compactionDefaultFamily() {
  const catalog = loadModelCatalog();
  return (catalog.role('compaction') ?? catalog.defaultModel).id;
}

const isPlanFamily = (id: string) => planModelOfFamily(id) !== null;
const isKnownFamily = (id: string) => loadModelCatalog().model(id) !== null || isPlanFamily(id);

async function settings(tx: AgentTransaction, lock = false) {
  const row = await stored(tx, lock);
  if (!row)
    return {
      ...compactionDefaults,
      modelFamilyId: sameAsChatModel,
      fallbackFamilyId: compactionDefaultFamily(),
      revision: 0,
      editorMembershipId: null,
      updatedAt: null,
    };
  const modelFamilyId =
    row.modelFamilyId === sameAsChatModel || isKnownFamily(row.modelFamilyId)
      ? row.modelFamilyId
      : compactionDefaultFamily();
  const fallbackFamilyId =
    row.fallbackFamilyId && isKnownFamily(row.fallbackFamilyId) && row.fallbackFamilyId !== modelFamilyId
      ? row.fallbackFamilyId
      : null;
  return { ...row, modelFamilyId, fallbackFamilyId, updatedAt: row.updatedAt.toISOString() };
}

const chosenFamilies = (policy: { modelFamilyId: string; fallbackFamilyId: string | null }) =>
  [policy.modelFamilyId, policy.fallbackFamilyId].filter((id): id is string => id !== null && id !== sameAsChatModel);

async function availableFamilies(tx: AgentTransaction, familyIds: readonly string[]) {
  return new Set((await modelAvailability(tx, { familyIds })).filter(row => row.enabled).map(row => row.familyId));
}

async function summaryChoices(
  tx: AgentTransaction,
  membershipId: string,
  chosen: readonly string[],
): Promise<CompactionBudgetFamily[]> {
  const catalog = loadModelCatalog();
  const available = await availableFamilies(tx, chosen);
  const always = new Set([compactionDefaultFamily(), catalog.defaultModel.id]);
  const choices = new Map<string, CompactionBudgetFamily>();
  for (const model of catalog.models)
    if (!isPlanProvider(model.route.type) && (model.selectable || always.has(model.id)))
      choices.set(model.id, {
        id: model.id,
        name: model.name,
        enabled: !model.paused && available.has(model.id),
        source: 'workspace',
      });
  for (const { id, name, source, provider } of await agentModelChoices(tx, catalog, membershipId))
    if (source !== 'workspace') choices.set(id, { id, name, enabled: true, source, provider });
  for (const id of chosen) {
    if (choices.has(id)) continue;
    const plan = planModelOfFamily(id);
    const model = catalog.model(id);
    choices.set(id, {
      id,
      name: model?.name ?? planModelNameFromId(plan?.model ?? id),
      enabled: !model?.paused && available.has(id),
      source: plan ? (isByokProvider(plan.provider) ? 'byok' : 'subscription') : 'workspace',
      ...(plan ? { provider: plan.provider } : {}),
    });
  }
  return [...choices.values()];
}

async function current(tx: AgentTransaction, membershipId: string, lock = false): Promise<CompactionPolicy> {
  const policy = await settings(tx, lock);
  return compactionPolicySchema.parse({
    ...policy,
    budgetFamilies: await summaryChoices(tx, membershipId, chosenFamilies(policy)),
  });
}

export async function effectiveCompactionPolicy(
  tx: AgentTransaction,
  chatModel?: string,
): Promise<EffectiveCompactionPolicy> {
  const policy = await settings(tx);
  const chosen = [policy.modelFamilyId, policy.fallbackFamilyId].flatMap(id => {
    if (id === null) return [];
    if (chatModel !== undefined) return [id === sameAsChatModel ? chatModel : id];
    return [id === sameAsChatModel || isPlanFamily(id) ? compactionDefaultFamily() : id];
  });
  const available = await availableFamilies(tx, chosen);
  return {
    automatic: policy.automatic,
    triggerPercent: policy.triggerPercent,
    targetPercent: policy.targetPercent,
    outputPrompt: policy.outputPrompt,
    revision: policy.revision,
    families: [...new Set(chosen)].filter(family => available.has(family)),
  };
}

export function createCompactionPolicyService(runtime: AgentStorage, eligible: ModelFamilyEligibility = () => false) {
  function authorized<T>(
    workspaceId: string,
    user: string,
    write: boolean,
    operation: (tx: AgentTransaction, actor: HumanActor) => Promise<T>,
  ) {
    return runtime.transaction(uuidSchema.parse(workspaceId), commonCompatibility, async tx => {
      const actor = await lockAndResolveHuman(tx, user, write ? 'write' : 'read');
      const member = await currentMember(tx, actor);
      if (write && member.role !== 'admin') throw new AccessDenied();
      return operation(tx, actor);
    });
  }
  async function read(workspaceId: string, user: string) {
    return authorized(workspaceId, user, false, async (tx, actor) => {
      const policy = await current(tx, actor.membershipId);
      const budgetFamilies = await Promise.all(
        policy.budgetFamilies.map(async family => ({
          ...family,
          enabled:
            family.enabled &&
            (isPlanFamily(family.id) || (await eligible({ workspaceId, modelFamilyId: family.id })) === true),
        })),
      );
      return compactionPolicySchema.parse({ ...policy, budgetFamilies });
    });
  }
  async function save(workspaceId: string, user: string, value: unknown) {
    workspaceId = uuidSchema.parse(workspaceId);
    const input = compactionPolicyCommandSchema.parse(value);
    return authorized(workspaceId, user, true, async (tx, actor) => {
      const previous = (
        await tx.client.query(
          `SELECT input, receipt FROM ${relation(tx, 'tf_compaction_policy_commands')} WHERE membership_id=$1 AND request_id=$2`,
          [actor.membershipId, input.requestId],
        )
      ).rows[0];
      if (previous) {
        if (canonicalJson(previous.input) !== canonicalJson(input)) throw new AgentError('idempotency-conflict');
        return compactionPolicyReceiptSchema.parse(previous.receipt);
      }
      const before = await current(tx, actor.membershipId, true);
      if (before.revision !== input.expectedRevision) throw new AgentError('compaction-policy-revision-conflict');
      const kept = new Set(before.revision ? chosenFamilies(before) : []);
      for (const family of chosenFamilies(input)) {
        if (isPlanFamily(family) && kept.has(family)) continue;
        const choice = before.budgetFamilies.find(item => item.id === family);
        if (!choice) throw new AgentError('model-family-unavailable', 400);
        if (!choice.enabled) throw new AgentError('workspace-disabled', 400);
        if (!isPlanFamily(family) && (await eligible({ workspaceId, modelFamilyId: family })) !== true)
          throw new AgentError('model-family-unavailable', 400);
      }
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_compaction_policy')} (singleton, automatic, trigger_percent, target_percent, model_family_id, fallback_family_id, output_prompt, revision, editor_membership_id)
        VALUES (true,$1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (singleton) DO UPDATE SET automatic=EXCLUDED.automatic, trigger_percent=EXCLUDED.trigger_percent, target_percent=EXCLUDED.target_percent,
        model_family_id=EXCLUDED.model_family_id, fallback_family_id=EXCLUDED.fallback_family_id, output_prompt=EXCLUDED.output_prompt, revision=EXCLUDED.revision,
        editor_membership_id=EXCLUDED.editor_membership_id, updated_at=clock_timestamp()`,
        [
          input.automatic,
          input.triggerPercent,
          input.targetPercent,
          input.modelFamilyId,
          input.fallbackFamilyId,
          input.outputPrompt,
          before.revision + 1,
          actor.membershipId,
        ],
      );
      const receipt = { requestId: input.requestId, ...(await current(tx, actor.membershipId)) };
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_compaction_policy_commands')} (membership_id,request_id,input,receipt) VALUES ($1,$2,$3,$4)`,
        [actor.membershipId, input.requestId, input, receipt],
      );
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_audit_events')} (id,actor_id,operation,subject_id) VALUES ($1,$2,'conversation.compaction.policy.save',$3)`,
        [randomUUID(), actor.membershipId, input.requestId],
      );
      return compactionPolicyReceiptSchema.parse(receipt);
    });
  }
  return { read, save };
}
