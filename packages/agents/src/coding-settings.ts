import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, currentMember, type HumanActor, lockAndResolveHuman, uuidSchema } from '@tulipfarm/access';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import {
  isByokProvider,
  isPlanProvider,
  loadModelCatalog,
  planModelNameFromId,
  planModelOfFamily,
  type ServedModelCatalog,
} from '@tulipfarm/config';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { AgentError } from './saved-contracts.ts';
import { memberCodingPlanModels, modelAvailability, modelFamilyEnabled } from './model-availability.ts';
import { getMemberCodeSettingsInTx } from './code-session-store.ts';
import type { CodingAgent } from './coding-run-contracts.ts';
import { resolvePiModel } from './pi-model.ts';
import { piEndpointReachable } from './pi-route.ts';
import {
  codingAgentOfModel,
  codingSettingsCommandSchema,
  codingSettingsReceiptSchema,
  codingSettingsSchema,
  type CodingModelChoice,
  type CodingSettings,
} from './coding-settings-contracts.ts';

const codingSettingsVersion = 181;
const memberCodeSettingsVersion = 144;

const storedSchema = z.object({
  defaultModelId: z.string().nullable(),
  revision: z.number().int(),
  editorMembershipId: z.uuid(),
  updatedAt: z.date(),
});

async function stored(tx: AgentTransaction, lock = false) {
  if (!('commonVersion' in tx) || Number(tx.commonVersion) < codingSettingsVersion) return null;
  const row = (
    await tx.client.query(
      `SELECT default_model_id AS "defaultModelId", revision, editor_membership_id AS "editorMembershipId", updated_at AS "updatedAt"
      FROM ${relation(tx, 'tf_coding_settings')} ${lock ? 'FOR UPDATE' : ''}`,
    )
  ).rows[0];
  return row ? storedSchema.parse(row) : null;
}

async function choices(
  tx: AgentTransaction,
  catalog: ServedModelCatalog,
  membershipId: string,
): Promise<CodingModelChoice[]> {
  const availability = new Map((await modelAvailability(tx)).map(row => [row.familyId, row.enabled]));
  const workspace = catalog.models
    .filter(model => model.selectable && availability.has(model.id) && !isPlanProvider(model.route.type))
    .map((model): CodingModelChoice => {
      const route = resolvePiModel(model.id);
      return {
        id: model.id,
        name: model.name,
        source: 'workspace',
        provider: model.vendor,
        agent: 'pi',
        unavailableReason:
          model.paused || !availability.get(model.id)
            ? 'turned-off'
            : route === null
              ? 'unsupported-provider'
              : route.status === 'ready'
                ? null
                : route.reason,
      };
    });
  const listed = new Set(workspace.map(model => model.id));
  const plans = (await memberCodingPlanModels(tx, membershipId))
    .filter(model => !listed.has(model.id))
    .map((model): CodingModelChoice => ({
      id: model.id,
      name: model.name,
      source: model.source,
      provider: model.provider,
      agent: codingAgentOfModel(model.id),
      unavailableReason: model.endpoint && !piEndpointReachable(model.endpoint) ? 'private-endpoint' : null,
    }));
  return [...workspace, ...plans];
}

async function current(
  tx: AgentTransaction,
  catalog: ServedModelCatalog,
  membershipId: string,
  lock = false,
): Promise<CodingSettings> {
  const row = await stored(tx, lock);
  const models = await choices(tx, catalog, membershipId);
  const defaultModelId = row?.defaultModelId ?? null;
  if (
    defaultModelId &&
    !models.some(model => model.id === defaultModelId) &&
    !(await modelFamilyEnabled(tx, defaultModelId))
  ) {
    const provider = planModelOfFamily(defaultModelId)?.provider;
    if (provider)
      models.push({
        id: defaultModelId,
        name: planModelNameFromId(defaultModelId) ?? defaultModelId,
        source: isByokProvider(provider) ? 'byok' : 'subscription',
        provider,
        agent: codingAgentOfModel(defaultModelId),
        unavailableReason: 'turned-off',
      });
  }
  return codingSettingsSchema.parse({
    defaultModelId,
    defaultModelName: defaultModelId
      ? (models.find(model => model.id === defaultModelId)?.name ??
        catalog.model(defaultModelId)?.name ??
        planModelNameFromId(defaultModelId) ??
        defaultModelId)
      : null,
    defaultAgent: defaultModelId ? codingAgentOfModel(defaultModelId) : null,
    revision: row?.revision ?? 0,
    editorMembershipId: row?.editorMembershipId ?? null,
    updatedAt: row?.updatedAt.toISOString() ?? null,
    models,
  });
}

export type CodingPreferences = {
  readonly defaultAgent: CodingAgent | null;
  readonly agentModels: Readonly<Partial<Record<CodingAgent, string | undefined>>>;
  readonly workspaceModel: string | null;
};

export async function workspaceCodingModel(tx: AgentTransaction): Promise<string | null> {
  const model = (await stored(tx))?.defaultModelId ?? null;
  return model && (await modelFamilyEnabled(tx, model)) ? model : null;
}

export async function loadCodingPreferences(
  storage: AgentStorage,
  workspaceId: string,
  membershipId: string,
): Promise<CodingPreferences> {
  return storage.transaction(workspaceId, commonCompatibility, async tx => {
    const member =
      tx.commonVersion < memberCodeSettingsVersion
        ? { defaultAgent: null, agentModels: {} }
        : await getMemberCodeSettingsInTx(tx, membershipId);
    return {
      defaultAgent: member.defaultAgent,
      agentModels: member.agentModels,
      workspaceModel: await workspaceCodingModel(tx),
    };
  });
}

export function createCodingSettingsService(runtime: AgentStorage) {
  function authorized<T>(
    workspaceId: string,
    user: string,
    admin: boolean,
    operation: (tx: AgentTransaction, actor: HumanActor) => Promise<T>,
  ) {
    return runtime.transaction(uuidSchema.parse(workspaceId), commonCompatibility, async tx => {
      const actor = await lockAndResolveHuman(tx, user, 'read');
      const member = await currentMember(tx, actor);
      if (admin && member.role !== 'admin') throw new AccessDenied();
      if (admin && tx.commonVersion < codingSettingsVersion) throw new AgentError('coding-settings-unavailable', 503);
      return operation(tx, actor);
    });
  }
  async function read(workspaceId: string, user: string) {
    return authorized(workspaceId, user, false, (tx, actor) => current(tx, loadModelCatalog(), actor.membershipId));
  }
  async function save(workspaceId: string, user: string, value: unknown) {
    const input = codingSettingsCommandSchema.parse(value);
    return authorized(workspaceId, user, true, async (tx, actor) => {
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 648302))', [
        `${tx.schema}:coding-settings`,
      ]);
      const previous = (
        await tx.client.query(
          `SELECT input, receipt FROM ${relation(tx, 'tf_coding_settings_commands')} WHERE membership_id=$1 AND request_id=$2`,
          [actor.membershipId, input.requestId],
        )
      ).rows[0];
      if (previous) {
        if (canonicalJson(previous.input) !== canonicalJson(input)) throw new AgentError('idempotency-conflict');
        return codingSettingsReceiptSchema.parse(previous.receipt);
      }
      const catalog = loadModelCatalog();
      const before = await current(tx, catalog, actor.membershipId, true);
      if (before.revision !== input.expectedRevision) throw new AgentError('coding-settings-revision-conflict');
      if (
        input.defaultModelId !== null &&
        input.defaultModelId !== before.defaultModelId &&
        !before.models.some(model => model.id === input.defaultModelId && model.unavailableReason === null)
      )
        throw new AgentError('model-family-unavailable', 400);
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_coding_settings')} (singleton, default_model_id, revision, editor_membership_id)
        VALUES (true,$1,$2,$3) ON CONFLICT (singleton) DO UPDATE SET default_model_id=EXCLUDED.default_model_id,
        revision=EXCLUDED.revision, editor_membership_id=EXCLUDED.editor_membership_id, updated_at=clock_timestamp()`,
        [input.defaultModelId, before.revision + 1, actor.membershipId],
      );
      const receipt = codingSettingsReceiptSchema.parse({
        requestId: input.requestId,
        ...(await current(tx, catalog, actor.membershipId)),
      });
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_coding_settings_commands')} (membership_id,request_id,input,receipt) VALUES ($1,$2,$3,$4)`,
        [actor.membershipId, input.requestId, input, receipt],
      );
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_audit_events')} (id,actor_id,operation,subject_id) VALUES ($1,$2,'model.coding-settings.save',$3)`,
        [randomUUID(), actor.membershipId, input.requestId],
      );
      return receipt;
    });
  }
  async function commandStatus(workspaceId: string, user: string, requestId: string) {
    return authorized(workspaceId, user, true, async (tx, actor) => {
      const row = (
        await tx.client.query(
          `SELECT receipt FROM ${relation(tx, 'tf_coding_settings_commands')} WHERE membership_id=$1 AND request_id=$2`,
          [actor.membershipId, uuidSchema.parse(requestId)],
        )
      ).rows[0];
      if (!row) throw new AccessDenied();
      return codingSettingsReceiptSchema.parse(row.receipt);
    });
  }
  return { read, save, commandStatus };
}
