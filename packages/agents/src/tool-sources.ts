import { apiCallResultSchema } from '@tulipfarm/api-calls/contracts';
import { z } from 'zod';
import { publicWebResultSchema } from '@tulipfarm/conversations/contracts';
import { AccessDenied, sourceDependenciesSchema, type HumanActor, type SourceDependency } from '@tulipfarm/access';
import { requiredScopes } from '@tulipfarm/google-workspace/operations';
import { googleOperationSchema } from '@tulipfarm/google-workspace/operation-contracts';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { storedImportSource } from '@tulipfarm/tables/imports';
import { blockedTableProposalSchema } from '@tulipfarm/tables/proposal-contracts';
import { referencedRecordIds } from '@tulipfarm/tables/query';
import { activeGeneration } from '@tulipfarm/tables/store';
import type { FrameworkCall } from './tools.ts';
import { taskFileReadResultSchema } from './contracts.ts';
import { documentUpload } from './google-tools.ts';
import { relation, type AgentTransaction } from './store.ts';
import { tasksTableId } from './task-reminders.ts';
import {
  agentQueryErrorSchema,
  agentQueryRecordListSchema,
  agentQuerySummarySchema,
  agentReferenceChoicesSchema,
  agentStaleRevisionSchema,
} from './record-contracts.ts';

export async function queryTargetTables(
  tx: AgentTransaction,
  call: { tool: string; tableId: string },
  result: unknown,
) {
  if (call.tool !== 'rows.list' && call.tool !== 'rows.summarize' && call.tool !== 'rows.resolveReference') return [];
  const resolved = agentReferenceChoicesSchema.safeParse(result);
  if (resolved.success) return [resolved.data.targetTableId];
  const page = z.union([agentQueryRecordListSchema, agentQuerySummarySchema]).safeParse(result);
  const failed = agentQueryErrorSchema.safeParse(result);
  if (!page.success && !failed.success) return [];
  const definition = (await activeGeneration(tx, call.tableId)).definition;
  const fieldIds = page.success
    ? referencedRecordIds(definition, page.data.query.where).map(item => item.fieldId)
    : (failed.data?.issues.flatMap(issue => (issue.choices?.length && issue.fieldId ? [issue.fieldId] : [])) ?? []);
  return [
    ...new Set(
      fieldIds.flatMap(id => {
        const field = definition.fields.find(item => item.id === id);
        return field?.kind === 'relationship' ? [field.targetTableId] : [];
      }),
    ),
  ].sort();
}

async function atlassianSource(tx: AgentTransaction, actor: HumanActor, id: string) {
  const row = z
    .object({
      account_id: z.uuid(),
      generation: z.number().int(),
      grants_version: z.number().int(),
      binding: z.unknown(),
    })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT s.account_id,s.binding,a.generation,a.grants_version FROM ${relation(tx, 'tf_atlassian_sources')} s JOIN ${relation(tx, 'tf_atlassian_accounts')} a ON a.id=s.account_id WHERE s.id=$1 AND s.membership_id=$2`,
          [id, actor.membershipId],
        )
      ).rows[0],
    );
  if (!row) throw new AccessDenied();
  return {
    kind: 'atlassian-source' as const,
    sourceId: id,
    accountId: row.account_id,
    membershipId: actor.membershipId,
    generation: row.generation,
    grantsVersion: row.grants_version,
    binding: canonicalJson(row.binding),
  };
}

export async function providerSources(
  tx: AgentTransaction,
  actor: HumanActor,
  call: FrameworkCall | McpProvenanceCall,
): Promise<SourceDependency[]> {
  switch (call.tool) {
    case 'mcp.call':
    case 'mcp.search':
    case 'mcp.describe':
      throw new AccessDenied();
    case 'atlassian.sources': {
      const rows = z
        .array(z.object({ id: z.uuid() }))
        .parse(
          (
            await tx.client.query(
              `SELECT id FROM ${relation(tx, 'tf_atlassian_sources')} WHERE membership_id=$1 ORDER BY created_at,id LIMIT 100`,
              [actor.membershipId],
            )
          ).rows,
        );
      return Promise.all(rows.map(row => atlassianSource(tx, actor, row.id)));
    }
    case 'github.issue.read': {
      const row = z
        .object({ generation: z.number().int(), grants_version: z.number().int() })
        .parse(
          (
            await tx.client.query(
              `SELECT generation,grants_version FROM ${relation(tx, 'tf_integrations')} WHERE id=$1`,
              [call.integrationId],
            )
          ).rows[0],
        );
      return [
        {
          kind: 'github-source',
          integrationId: call.integrationId,
          sourceId: call.sourceId,
          generation: row.generation,
          grantsVersion: row.grants_version,
        },
      ];
    }
    case 'atlassian.read':
    case 'atlassian.propose':
      return [await atlassianSource(tx, actor, call.sourceId)];
    case 'atlassian.proposal':
    case 'atlassian.execute': {
      const row = z
        .object({ source_id: z.uuid(), account_generation: z.number().int(), grants_version: z.number().int() })
        .parse(
          (
            await tx.client.query(
              `SELECT source_id,account_generation,grants_version FROM ${relation(tx, 'tf_atlassian_proposals')} WHERE id=$1 AND membership_id=$2`,
              [call.proposalId, actor.membershipId],
            )
          ).rows[0],
        );
      return [
        {
          ...(await atlassianSource(tx, actor, row.source_id)),
          generation: row.account_generation,
          grantsVersion: row.grants_version,
        },
      ];
    }
    case 'google.read':
    case 'google.propose': {
      const row = z
        .object({ id: z.uuid(), account_id: z.string(), generation: z.number().int(), scopes: z.array(z.string()) })
        .optional()
        .parse(
          (call.integrationId
            ? await tx.client.query(
                `SELECT i.id,i.account_id,i.generation,i.scopes
                   FROM ${relation(tx, 'tf_google_integrations')} i
                   WHERE i.id=$1 AND i.status='connected'
                     AND (
                       (i.ownership='personal' AND i.membership_id=$2 AND i.user_id=$3)
                       OR (i.ownership='shared' AND EXISTS(
                         SELECT 1 FROM ${relation(tx, 'tf_google_grants')} g
                         WHERE g.integration_id=i.id
                           AND (
                             g.grantee='workspace'
                             OR g.membership_id=$2
                             OR EXISTS(
                               SELECT 1 FROM ${relation(tx, 'tf_member_teams')} mt
                               WHERE mt.team_id=g.team_id AND mt.membership_id=$2
                             )
                           )
                       ))
                     )`,
                [call.integrationId, actor.membershipId, actor.userId],
              )
            : await tx.client.query(
                `SELECT id,account_id,generation,scopes FROM ${relation(tx, 'tf_google_integrations')}
                   WHERE membership_id=$1 AND user_id=$2 AND ownership='personal' AND status='connected'
                   ORDER BY id ASC LIMIT 1`,
                [actor.membershipId, actor.userId],
              )
          ).rows[0],
        );
      const operation =
        call.operation ?? (call.tool === 'google.propose' && call.document ? documentUpload(call.document) : undefined);
      if (!row || !operation) return [];
      return [
        {
          kind: 'google-integration',
          integrationId: row.id,
          accountId: row.account_id,
          generation: row.generation,
          membershipId: actor.membershipId,
          scopes: [...new Set(row.scopes)].sort(),
          requiredScopes: requiredScopes(operation),
        },
      ];
    }
    case 'google.status':
    case 'google.execute': {
      const row = z
        .object({
          integration_id: z.uuid(),
          account_id: z.string(),
          generation: z.number().int(),
          scopes: z.array(z.string()),
          operation: googleOperationSchema,
        })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT integration_id,account_id,generation,scopes,operation FROM ${relation(tx, 'tf_google_proposals')} WHERE id=$1 AND membership_id=$2 AND user_id=$3`,
              [call.proposalId, actor.membershipId, actor.userId],
            )
          ).rows[0],
        );
      if (!row) throw new AccessDenied();
      return [
        {
          kind: 'google-integration',
          integrationId: row.integration_id,
          accountId: row.account_id,
          generation: row.generation,
          membershipId: actor.membershipId,
          scopes: row.scopes,
          requiredScopes: requiredScopes(row.operation),
        },
      ];
    }
    default:
      return [];
  }
}

const ids = z.array(z.object({ id: z.uuid() }));
type McpProvenanceCall = { tool: 'mcp.call' | 'mcp.search' | 'mcp.describe' };
export function apiCallSources(result: unknown, conversationId: string | null): SourceDependency[] {
  const parsed = apiCallResultSchema.parse(result);
  if (parsed.status !== 'sent') return [];
  if (parsed.secrets.length || parsed.privateHost)
    return conversationId ? [{ kind: 'private-conversation', conversationId }] : [{ kind: 'unavailable' }];
  return [{ kind: 'public-web', url: publicSourceUrl(parsed.url) }];
}

export function publicSourceUrl(url: string) {
  return url.length <= 2048 ? url : `${new URL(url).origin}/`;
}

const archivedTableSources = (result: unknown): SourceDependency[] =>
  z
    .object({ archivedTables: z.array(z.object({ id: z.uuid(), revision: z.string() })).default([]) })
    .parse(result)
    .archivedTables.map(item => ({ kind: 'table-rows', tableId: item.id, revision: item.revision }));

async function tasksReadSince(tx: AgentTransaction, runId: string | undefined): Promise<SourceDependency> {
  const tableId = runId ? await tasksTableId(tx) : null;
  if (!tableId) throw new AccessDenied();
  const { id, revision } = await activeGeneration(tx, tableId);
  const unchanged = await tx.client.query(
    `SELECT 1 FROM ${relation(tx, 'tf_agent_runs')} r JOIN ${relation(tx, 'tf_table_generations')} g ON g.id=$2 WHERE r.id=$1 AND COALESCE(g.activated_at,g.created_at)<=r.created_at`,
    [runId, id],
  );
  if (!unchanged.rowCount) throw new AccessDenied();
  return { kind: 'table-rows', tableId, revision };
}

export async function resultSources(
  tx: AgentTransaction,
  call: FrameworkCall | McpProvenanceCall,
  result: unknown,
  actor?: HumanActor,
  { conversationId, runId }: { conversationId?: string | undefined; runId?: string | undefined } = {},
): Promise<SourceDependency[]> {
  switch (call.tool) {
    case 'drafts.decide': {
      if (!actor || !conversationId) throw new AccessDenied();
      if (z.object({ error: z.string() }).safeParse(result).success) return [];
      const { rows } = await tx.client.query(
        `SELECT d.sources FROM ${relation(tx, 'tf_chat_authoring_drafts')} d
         JOIN ${relation(tx, 'tf_chat_authoring_decisions')} a ON a.draft_id=d.id AND a.membership_id=d.membership_id
         WHERE d.id=$1 AND d.conversation_id=$2 AND d.membership_id=$3 AND d.user_id=$4`,
        [call.draftId, conversationId, actor.membershipId, actor.userId],
      );
      if (!rows[0]) throw new AccessDenied();
      return sourceDependenciesSchema.parse(rows[0].sources);
    }
    case 'mcp.call':
    case 'mcp.search':
    case 'mcp.describe':
      throw new AccessDenied();
    case 'tables.propose': {
      const blocked = blockedTableProposalSchema.safeParse(result);
      return blocked.success
        ? [{ kind: 'table-rows', tableId: blocked.data.tableId, revision: blocked.data.revision }]
        : [];
    }
    case 'tables.definitions':
      return z
        .object({ tables: z.array(z.object({ id: z.uuid(), revision: z.string() })) })
        .parse(result)
        .tables.map((item): SourceDependency => ({ kind: 'table-rows', tableId: item.id, revision: item.revision }))
        .concat(archivedTableSources(result));
    case 'rows.page':
      return [{ kind: 'table-rows', tableId: call.tableId, revision: call.revision }];
    case 'rows.reverse':
      return [];
    case 'rows.list':
    case 'rows.summarize':
    case 'rows.classify':
    case 'rows.resolveReference': {
      if (agentStaleRevisionSchema.safeParse(result).success) return [];
      const targets = await queryTargetTables(tx, call, result);
      const linked = await Promise.all(
        targets.map(async tableId => ({
          kind: 'table-rows' as const,
          tableId,
          revision: (await activeGeneration(tx, tableId)).revision,
        })),
      );
      const listed = agentQueryRecordListSchema.safeParse(result);
      const others = (listed.data?.otherTables?.tables ?? [])
        .filter(item => !targets.includes(item.tableId))
        .map(item => ({ kind: 'table-rows' as const, tableId: item.tableId, revision: item.appliedRevision }));
      return [
        { kind: 'table-rows', tableId: call.tableId, revision: call.expectedAppliedRevision },
        ...linked,
        ...others,
      ];
    }
    case 'rows.get':
    case 'rows.create':
    case 'rows.create.batch':
    case 'rows.update':
    case 'rows.update.batch':
      return [{ kind: 'table-rows', tableId: call.tableId, revision: call.expectedAppliedRevision }];
    case 'rows.delete':
      return [];
    case 'github.issue.read':
      return [];
    case 'github.personal.account':
    case 'github.personal.read':
    case 'github.personal.download':
    case 'github.personal.propose':
    case 'github.personal.execute':
      return [];
    case 'github.investigation.account':
    case 'github.investigation.repositories':
    case 'github.investigation.read':
      return [];
    case 'knowledge.search':
    case 'knowledge.read':
    case 'knowledge.retrieve':
    case 'knowledge.list':
    case 'knowledge.sources':
    case 'knowledge.add':
    case 'knowledge.update':
    case 'knowledge.remove':
    case 'memory.read':
    case 'memory.edit':
    case 'memory.forget':
    case 'integrations.list':
    case 'integrations.connect':
    case 'integrations.disconnect':
    case 'integrations.mcp.search':
    case 'integrations.mcp.connect':
    case 'conversation.messages.read':
      return [];
    case 'files.read': {
      const read = taskFileReadResultSchema.safeParse(result);
      if (!read.success || !('source' in read.data)) return [];
      if (read.data.private) return [{ kind: 'unavailable' }];
      return read.data.url ? [{ kind: 'public-web', url: publicSourceUrl(read.data.url) }] : [];
    }
    case 'web.fetch':
      return [{ kind: 'public-web', url: call.url }];
    case 'api.request':
      return apiCallSources(result, null);
    case 'web.search':
      return publicWebResultSchema.parse(result).sources.map(source => ({ kind: 'public-web', url: source.url }));
    case 'tables.list':
      return z
        .object({ tables: z.array(z.object({ id: z.uuid(), savedRevision: z.string() })) })
        .parse(result)
        .tables.map((item): SourceDependency => ({
          kind: 'table-schema',
          tableId: item.id,
          revision: item.savedRevision,
        }))
        .concat(archivedTableSources(result));
    case 'schema.inspect':
    case 'schema.status':
      return [
        {
          kind: 'table-schema',
          tableId: call.tableId,
          revision: z.object({ savedRevision: z.string() }).parse(result).savedRevision,
        },
      ];
    case 'schema.context': {
      const teams = z
        .object({ teams: ids })
        .parse(result)
        .teams.map(item => ({ kind: 'creation-team' as const, teamId: item.id, authority: 'table' as const }));
      if (!call.tableId || z.object({ tableFound: z.boolean() }).parse(result).tableFound === false) return teams;
      const revision = z
        .string()
        .parse(
          (
            await tx.client.query(`SELECT target_revision FROM ${relation(tx, 'tf_table_catalog')} WHERE id=$1`, [
              call.tableId,
            ])
          ).rows[0]?.target_revision,
        );
      return [...teams, { kind: 'table-schema', tableId: call.tableId, revision }];
    }
    case 'agents.context':
      return z
        .object({ teams: ids })
        .parse(result)
        .teams.map(item => ({ kind: 'creation-team', teamId: item.id, authority: 'agent' }));
    case 'agents.list':
      if (call.archived) return [];
      return z
        .object({ agents: z.array(z.object({ id: z.uuid(), savedRevision: z.string() })) })
        .parse(result)
        .agents.map(item => ({ kind: 'agent-definition', agentId: item.id, revision: item.savedRevision }));
    case 'agents.runs':
    case 'agents.run':
      return [];
    case 'agents.read':
      if (z.strictObject({ id: z.literal(call.agentId), archived: z.literal(true) }).safeParse(result).success)
        return [];
      return [
        {
          kind: 'agent-definition',
          agentId: call.agentId,
          revision: z.object({ savedRevision: z.string() }).parse(result).savedRevision,
        },
      ];
    case 'workflows.read':
      return [
        {
          kind: 'workflow-definition',
          workflowId: call.workflowId,
          revision: z.object({ revision: z.uuid() }).parse(result).revision,
        },
      ];
    case 'workflows.providers':
      return z
        .object({ providers: z.array(z.object({ id: z.uuid(), generation: z.number().int().positive() })) })
        .parse(result)
        .providers.map(source => ({
          kind: 'workflow-provider',
          integrationId: source.id,
          generation: source.generation,
        }));
    case 'agents.task.start':
    case 'agents.task.read':
      return [
        {
          kind: 'private-task',
          taskId: call.tool === 'agents.task.start' ? z.object({ taskId: z.uuid() }).parse(result).taskId : call.taskId,
        },
      ];
    case 'skills.workspace':
      return z
        .object({ workspace: z.array(z.object({ id: z.uuid(), revision: z.string() })) })
        .parse(result)
        .workspace.map(item => ({ kind: 'workspace-skill', skillId: item.id, revision: item.revision }));
    case 'projects.list':
      return z
        .object({ projects: z.array(z.object({ id: z.uuid(), revision: z.number().int() })) })
        .parse(result)
        .projects.map(item => ({ kind: 'project', projectId: item.id, revision: item.revision }));
    case 'tables.import.file': {
      const stored = z.object({ fileId: z.uuid(), contentDigest: z.string() }).safeParse(result);
      if (!stored.success) return [];
      if (!actor) throw new AccessDenied();
      return [storedImportSource(actor, stored.data)];
    }
    case 'files.list':
      if (!actor) throw new AccessDenied();
      return z
        .object({ items: z.array(z.object({ id: z.uuid() })) })
        .parse(result)
        .items.map(
          item => ({ kind: 'library-file', fileId: item.id, membershipId: actor.membershipId, read: null }) as const,
        );
    case 'projects.read':
      return [
        {
          kind: 'project',
          projectId: call.projectId,
          revision: z.object({ revision: z.number().int() }).parse(result).revision,
        },
      ];
    case 'skills.workspace.read':
      return [
        {
          kind: 'workspace-skill',
          skillId: call.skillId,
          revision: z.object({ revision: z.string() }).parse(result).revision,
        },
      ];
    case 'skills.load':
    case 'skills.files.read':
      return [{ kind: 'workspace-skill', skillId: call.skillId, revision: call.revision }];
    case 'skills.execute':
      return z.uuid().safeParse(call.skillId).success
        ? [{ kind: 'workspace-skill', skillId: call.skillId, revision: call.revision }]
        : [];
    case 'skills.read':
      return z.uuid().safeParse(call.skillId).success
        ? [
            {
              kind: 'workspace-skill',
              skillId: call.skillId,
              revision: z.object({ revision: z.string().regex(/^[a-f0-9]{64}$/) }).parse(result).revision,
            },
          ]
        : [];
    case 'skills.import':
    case 'skills.import.status':
    case 'skills.import.select':
    case 'execution.run':
    case 'coding.run':
      return [];
    case 'atlassian.sources':
      return [];
    case 'atlassian.read':
    case 'atlassian.propose':
    case 'atlassian.proposal':
    case 'atlassian.execute':
    case 'google.read':
    case 'google.propose':
    case 'google.status':
    case 'google.execute':
    case 'slack.resolve':
    case 'slack.member.notify':
    case 'slack.message.send':
    case 'slack.thread.reply':
    case 'slack.reaction.add':
    case 'slack.thread.react':
    case 'tables.import.attachments':
    case 'tables.import.paste':
    case 'files.create':
    case 'images.generate':
    case 'agents.status':
    case 'agents.draft':
    case 'skills.draft':
    case 'workflows.list':
    case 'workflows.runs':
    case 'workflows.run':
    case 'workflows.draft':
    case 'workflows.archive':
    case 'workflows.restore':
    case 'workflows.retry':
    case 'workflows.start':
    case 'workflows.cancel':
    case 'projects.draft':
    case 'files.rename':
    case 'files.move':
    case 'files.trash':
    case 'files.restore':
    case 'files.share':
    case 'members.find':
    case 'agents.archive':
    case 'agents.restore':
    case 'skills.archive':
    case 'skills.restore':
    case 'skills.list':
    case 'packages.inspect':
    case 'followups.schedule':
    case 'followups.notify':
    case 'followups.list':
    case 'followups.cancel':
    case 'apps.list':
    case 'apps.create':
    case 'apps.status':
    case 'apps.builds':
    case 'apps.files.list':
    case 'apps.files.read':
    case 'apps.files.write':
    case 'apps.files.delete':
    // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
    case 'apps.preview.build':
    case 'apps.code.run':
    case 'apps.data.list':
    case 'apps.data.create':
    case 'apps.data.share':
    case 'apps.data.approve':
    case 'apps.data.revoke':
      return [];
    case 'bud.preference.ask':
    case 'bud.preference.propose':
    case 'bud.name.set':
    case 'present.choice':
    case 'secrets.request':
    case 'secrets.list':
    case 'plans.create':
    case 'plans.read':
    case 'plans.pdf':
    case 'plans.update':
    case 'plans.claim':
    case 'plans.report':
    case 'plans.start':
    case 'agents.delegate':
    case 'browser.act':
    case 'browser.handoff':
    case 'browser.signIn':
    case 'browser.upload':
      throw new AccessDenied();
    case 'tasks.list':
    case 'tasks.get':
    case 'tasks.create':
    case 'tasks.update':
    case 'tasks.assign':
    case 'tasks.comment':
    case 'tasks.remind': {
      if (z.object({ error: z.string() }).safeParse(result).success) return [];
      return [await tasksReadSince(tx, runId)];
    }
    default: {
      const exhaustive: never = call;
      return exhaustive;
    }
  }
}
