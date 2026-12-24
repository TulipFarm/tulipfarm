import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, currentMember, type HumanActor, lockAndResolveHuman, uuidSchema } from '@tulipfarm/access';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { isPlanProvider, ModelResolutionError, reserveModelCost, type ResolvedModel } from '@tulipfarm/config';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { AgentError } from './saved-contracts.ts';
import { agentModelChoices, modelAvailability } from './model-availability.ts';
import { modelEnvironment, type ModelEnvironment } from './model-environment.ts';
import {
  coachSettingsCommandSchema,
  coachSettingsReceiptSchema,
  coachSettingsSchema,
  type CoachModelChoice,
  type CoachModelUnavailableReason,
  type CoachSettings,
} from './coach-settings-contracts.ts';

export type CoachLimits = {
  readonly inputBytes: number;
  readonly outputTokens: number;
  readonly maximumPicoUsd: string;
};

const storedSchema = z.object({
  modelId: z.string().nullable(),
  revision: z.number().int(),
  editorMembershipId: z.uuid(),
  updatedAt: z.date(),
});

const coachSettingsInstalled = (tx: AgentTransaction) =>
  relationInstalled(tx.client, relation(tx, 'tf_coach_settings'));

async function readStoredCoachSettings(tx: AgentTransaction, lock = false) {
  if (!(await coachSettingsInstalled(tx))) return null;
  const row = (
    await tx.client.query(
      `SELECT model_id AS "modelId", revision, editor_membership_id AS "editorMembershipId", updated_at AS "updatedAt"
      FROM ${relation(tx, 'tf_coach_settings')} ${lock ? 'FOR UPDATE' : ''}`,
    )
  ).rows[0];
  return row ? storedSchema.parse(row) : null;
}

function resolveModelOrNull(environment: ModelEnvironment, familyId: string) {
  try {
    return environment.resolve(familyId);
  } catch (error) {
    if (error instanceof ModelResolutionError) return null;
    throw error;
  }
}

export function coachModelLimitProblem(resolution: ResolvedModel, limits: CoachLimits) {
  if (limits.inputBytes > resolution.route.maxInputTokens) return 'input-limit';
  if (limits.outputTokens > resolution.route.maxOutputTokens) return 'output-limit';
  return null;
}

export function coachCallQuote(resolution: ResolvedModel, limits: Pick<CoachLimits, 'inputBytes' | 'outputTokens'>) {
  return {
    ...resolution,
    maxInputTokens: limits.inputBytes,
    maxOutputTokens: limits.outputTokens,
    date: new Date().toISOString().slice(0, 10),
  };
}

function largestCallCost(resolution: ResolvedModel, limits: CoachLimits): bigint | null {
  try {
    const cost = BigInt(reserveModelCost(coachCallQuote(resolution, limits)));
    return cost > 0n ? cost : null;
  } catch {
    return null;
  }
}

function deploymentCallCost(environment: ModelEnvironment, familyId: string, limits: CoachLimits): bigint {
  const deployment = environment.catalog.role('recommendation');
  if (!deployment || deployment.id === familyId) return 0n;
  const resolution = resolveModelOrNull(environment, deployment.id);
  const cost = resolution && largestCallCost(resolution, limits);
  return cost && cost <= BigInt(limits.maximumPicoUsd) ? cost : 0n;
}

function coachModelProblem(
  environment: ModelEnvironment,
  familyId: string,
  enabled: boolean,
  limits: CoachLimits | null,
): CoachModelUnavailableReason | null {
  if (!limits) return 'limits-not-set';
  const model = environment.catalog.models.find(item => item.id === familyId);
  if (!model) return 'not-served';
  if (isPlanProvider(model.route.type)) return 'personal-plan';
  if (!enabled || model.paused || !model.selectable) return 'turned-off';
  const resolution = resolveModelOrNull(environment, familyId);
  if (!resolution || !environment.inference(resolution)) return 'not-served';
  const limitProblem = coachModelLimitProblem(resolution, limits);
  if (limitProblem) return limitProblem;
  const cost = largestCallCost(resolution, limits);
  if (cost === null) return 'price-unknown';
  const total = cost + deploymentCallCost(environment, familyId, limits);
  return total > BigInt(limits.maximumPicoUsd) ? 'spend-limit' : null;
}

export async function workspaceCoachModel(
  tx: AgentTransaction,
  limits: CoachLimits,
  environment: ModelEnvironment = modelEnvironment(),
): Promise<{ familyId: string; unavailableReason: CoachModelUnavailableReason | null } | null> {
  const familyId = (await readStoredCoachSettings(tx))?.modelId;
  if (!familyId) return null;
  const enabled = (await modelAvailability(tx)).some(row => row.familyId === familyId && row.enabled);
  return { familyId, unavailableReason: coachModelProblem(environment, familyId, enabled, limits) };
}

async function coachModelChoices(
  tx: AgentTransaction,
  environment: ModelEnvironment,
  limits: CoachLimits | null,
  membershipId: string,
  chosen: string | null,
): Promise<CoachModelChoice[]> {
  const { catalog } = environment;
  const enabledByFamily = new Map((await modelAvailability(tx)).map(row => [row.familyId, row.enabled]));
  const workspace = catalog.models
    .filter(model => model.selectable && enabledByFamily.has(model.id) && !isPlanProvider(model.route.type))
    .map((model): CoachModelChoice => ({
      id: model.id,
      name: model.name,
      source: 'workspace',
      provider: model.vendor,
      unavailableReason: coachModelProblem(environment, model.id, enabledByFamily.get(model.id) ?? false, limits),
    }));
  const plans = (await agentModelChoices(tx, catalog, membershipId)).flatMap((model): CoachModelChoice[] =>
    model.source === 'workspace'
      ? []
      : [
          {
            id: model.id,
            name: model.name,
            source: model.source,
            provider: model.provider,
            unavailableReason: 'personal-plan',
          },
        ],
  );
  const models = [...workspace, ...plans];
  if (chosen && !models.some(model => model.id === chosen))
    models.push({
      id: chosen,
      name: catalog.models.find(model => model.id === chosen)?.name ?? chosen,
      source: 'workspace',
      provider: '',
      unavailableReason: 'not-served',
    });
  return models;
}

async function currentCoachSettings(
  tx: AgentTransaction,
  limits: CoachLimits | null,
  membershipId: string,
  lock = false,
): Promise<CoachSettings> {
  const environment = modelEnvironment();
  const row = await readStoredCoachSettings(tx, lock);
  const modelId = row?.modelId ?? null;
  return coachSettingsSchema.parse({
    modelId,
    deploymentModelName: environment.catalog.role('recommendation')?.name ?? null,
    limitsSet: limits !== null,
    revision: row?.revision ?? 0,
    editorMembershipId: row?.editorMembershipId ?? null,
    updatedAt: row?.updatedAt.toISOString() ?? null,
    models: await coachModelChoices(tx, environment, limits, membershipId, modelId),
  });
}

export function createCoachSettingsService(runtime: AgentStorage, readLimits: () => CoachLimits | null) {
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
      if (admin && !(await coachSettingsInstalled(tx))) throw new AgentError('coach-settings-unavailable', 503);
      return operation(tx, actor);
    });
  }
  async function read(workspaceId: string, user: string) {
    return authorized(workspaceId, user, false, (tx, actor) =>
      currentCoachSettings(tx, readLimits(), actor.membershipId),
    );
  }
  async function save(workspaceId: string, user: string, value: unknown) {
    const input = coachSettingsCommandSchema.parse(value);
    return authorized(workspaceId, user, true, async (tx, actor) => {
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 648303))', [
        `${tx.schema}:coach-settings`,
      ]);
      const previous = (
        await tx.client.query(
          `SELECT input, receipt FROM ${relation(tx, 'tf_coach_settings_commands')} WHERE membership_id=$1 AND request_id=$2`,
          [actor.membershipId, input.requestId],
        )
      ).rows[0];
      if (previous) {
        if (canonicalJson(previous.input) !== canonicalJson(input)) throw new AgentError('idempotency-conflict');
        return coachSettingsReceiptSchema.parse(previous.receipt);
      }
      const limits = readLimits();
      const before = await currentCoachSettings(tx, limits, actor.membershipId, true);
      if (before.revision !== input.expectedRevision) throw new AgentError('coach-settings-revision-conflict');
      if (
        input.modelId !== null &&
        input.modelId !== before.modelId &&
        !before.models.some(model => model.id === input.modelId && model.unavailableReason === null)
      )
        throw new AgentError('model-family-unavailable', 400);
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_coach_settings')} (singleton, model_id, revision, editor_membership_id)
        VALUES (true,$1,$2,$3) ON CONFLICT (singleton) DO UPDATE SET model_id=EXCLUDED.model_id,
        revision=EXCLUDED.revision, editor_membership_id=EXCLUDED.editor_membership_id, updated_at=clock_timestamp()`,
        [input.modelId, before.revision + 1, actor.membershipId],
      );
      const receipt = coachSettingsReceiptSchema.parse({
        requestId: input.requestId,
        ...(await currentCoachSettings(tx, limits, actor.membershipId)),
      });
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_coach_settings_commands')} (membership_id,request_id,input,receipt) VALUES ($1,$2,$3,$4)`,
        [actor.membershipId, input.requestId, input, receipt],
      );
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_audit_events')} (id,actor_id,operation,subject_id) VALUES ($1,$2,'model.coach-settings.save',$3)`,
        [randomUUID(), actor.membershipId, input.requestId],
      );
      return receipt;
    });
  }
  async function commandStatus(workspaceId: string, user: string, requestId: string) {
    return authorized(workspaceId, user, true, async (tx, actor) => {
      const row = (
        await tx.client.query(
          `SELECT receipt FROM ${relation(tx, 'tf_coach_settings_commands')} WHERE membership_id=$1 AND request_id=$2`,
          [actor.membershipId, uuidSchema.parse(requestId)],
        )
      ).rows[0];
      if (!row) throw new AccessDenied();
      return coachSettingsReceiptSchema.parse(row.receipt);
    });
  }
  return { read, save, commandStatus };
}
