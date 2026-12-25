import { createHash } from 'node:crypto';
import type { workspaceZip } from './workspace-zip.ts';
import { AccessDenied, humanTableGrantPredicate, type HumanActor } from '@tulipfarm/access';
import { requireAgentPermission } from '@tulipfarm/agents/saved-service';
import { humanReadableTableFiles } from '@tulipfarm/agents/table-sources';
import { createTableService } from '@tulipfarm/tables/service';
import type { createFiles } from '@tulipfarm/files';
import type { createWorkflows } from '@tulipfarm/workflows';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';

export type ExportSources = {
  runtime: WorkspaceRuntime;
  files: ReturnType<typeof createFiles> | undefined;
  workflows: ReturnType<typeof createWorkflows>;
};
export type ExportTransaction = Parameters<Parameters<WorkspaceRuntime['transaction']>[2]>[0];
export const compatibility = { ...commonCompatibility, minimum: 190 };
export const digest = (content: Uint8Array | string) => createHash('sha256').update(content).digest('hex');
type Workflow = Awaited<ReturnType<ExportSources['workflows']['definition']>>['definition'];

function portableWorkflow(definition: Workflow) {
  const dependencies = new Set<string>();
  const triggers = definition.triggers.map(trigger => {
    if ('tableId' in trigger) dependencies.add(`tables/${trigger.tableId}.json`);
    if (['interval', 'cron', 'record', 'row', 'once', 'event'].includes(trigger.kind)) return trigger;
    return { id: trigger.id, kind: trigger.kind, requiresSetup: true };
  });
  const steps = definition.steps.map(step => {
    if ('tableId' in step) dependencies.add(`tables/${step.tableId}.json`);
    switch (step.kind) {
      case 'agent':
        dependencies.add(`agents/${step.agentId}.json`);
        return {
          id: step.id,
          kind: step.kind,
          agentId: step.agentId,
          prompt: step.prompt,
          context: step.context,
          triggerContext: step.triggerContext,
          limits: step.limits,
        };
      case 'http':
        return { id: step.id, kind: step.kind, method: step.method, requiresSetup: true };
      case 'coding':
        return {
          id: step.id,
          kind: step.kind,
          agent: step.agent,
          model: step.model,
          prompt: step.prompt,
          requiresSetup: true,
        };
      case 'slack-message':
        return { id: step.id, kind: step.kind, text: step.text, requiresSetup: true };
      default:
        return step;
    }
  });
  return {
    definition: { version: definition.version, name: definition.name, triggers, steps },
    dependencies: [...dependencies],
  };
}

async function permitted<T>(read: () => Promise<T>) {
  try {
    return await read();
  } catch (error) {
    if (error instanceof AccessDenied) return null;
    throw error;
  }
}

export const auditMargin = `interval '25 hours'`;

export async function snapshot(
  { runtime, files, workflows }: ExportSources,
  workspaceId: string,
  actor: HumanActor,
  auditBefore: string | null,
  progress?: (value: number) => Promise<void>,
  zip?: ReturnType<typeof workspaceZip>,
) {
  type Entry = {
    path: string;
    format: string;
    sha256: string;
    bytes: number;
    dependencies: string[];
    metadata?: unknown;
  };
  const entries: string[] = [];
  let manifestBytes = 0;
  function append(entry: Entry) {
    const line = JSON.stringify(entry);
    manifestBytes += Buffer.byteLength(line) + 1;
    if (entries.length >= 65533 || manifestBytes > 8 * 1024 * 1024) throw new Error('ZIP manifest limit exceeded');
    entries.push(line);
  }
  const read = <T>(work: (tx: ExportTransaction) => Promise<T>) =>
    runtime.transaction(workspaceId, compatibility, work);
  async function content(path: string, chunks: AsyncIterable<Uint8Array>) {
    const hash = createHash('sha256');
    let bytes = 0;
    async function* checked() {
      for await (const chunk of chunks) {
        hash.update(chunk);
        bytes += chunk.byteLength;
        yield chunk;
      }
    }
    if (zip) await zip.entry(path, checked());
    else
      for await (const chunk of chunks) {
        hash.update(chunk);
        bytes += chunk.byteLength;
      }
    return { path, bytes, sha256: hash.digest('hex') };
  }
  async function* encode(data: unknown) {
    yield Buffer.from(JSON.stringify(data));
  }
  async function json(path: string, data: unknown, dependencies: string[] = []) {
    append({ ...(await content(path, encode(data))), format: 'json', dependencies });
  }
  const tables = createTableService(runtime, { readableFiles: humanReadableTableFiles }, compatibility);
  const catalog = await read(async tx => {
    const grant = await humanTableGrantPredicate(tx, {
      membershipId: '$1',
      assetId: 'c.id',
      permissions: "ARRAY['table.row.read']::text[]",
    });
    return (
      await tx.client.query(
        `SELECT g.table_id AS id,g.revision,c.archived_at IS NOT NULL AS archived
      FROM ${qualified(tx.schema, 'tf_table_generations')} g JOIN ${qualified(tx.schema, 'tf_table_catalog')} c ON c.id=g.table_id
      WHERE g.state='active' AND ${grant} ORDER BY g.table_id LIMIT 32767`,
        [actor.membershipId],
      )
    ).rows;
  });
  if (catalog.length >= 32767) throw new Error('ZIP entry limit exceeded');
  const readableTables = new Set(catalog.map(table => `tables/${table.id}.json`));
  for (const table of catalog) {
    const path = `tables/${table.id}`;
    const definition = await read(
      async tx =>
        (
          await tx.client.query(
            `SELECT definition FROM ${qualified(tx.schema, 'tf_table_generations')} WHERE table_id=$1 AND revision=$2 AND state='active'`,
            [table.id, table.revision],
          )
        ).rows[0]?.definition,
    );
    if (!definition) throw new AccessDenied();
    await json(`${path}.json`, { ...table, definition });
    let after: string | null = null;
    let records = 0;
    const dependencies = new Set([`${path}.json`]);
    async function* lines() {
      do {
        const page = await tables.listPage(workspaceId, actor, {
          tableId: table.id,
          revision: table.revision,
          query: { limit: 100, after: after ?? undefined },
        });
        for (const { id, values, unavailableFileIds } of page.records) {
          for (const value of Object.values(values)) {
            if (value?.kind === 'relationship') {
              const target = `tables/${value.tableId}.json`;
              if (readableTables.has(target)) dependencies.add(target);
              else value.recordIds = [];
            }
            if (value?.kind === 'actor' && value.actor.type === 'agent')
              dependencies.add(`agents/${value.actor.id}.json`);
            if (value?.kind === 'file') {
              value.fileIds = value.fileIds.filter(file => !unavailableFileIds?.includes(file));
              for (const file of value.fileIds) dependencies.add(`files/${file}`);
            }
          }
          if (dependencies.size > 65533) throw new Error('ZIP dependency limit exceeded');
          records++;
          yield Buffer.from(`${JSON.stringify({ id, values })}\n`);
        }
        after = page.nextCursor;
      } while (after);
    }
    append({
      ...(await content(`${path}.jsonl`, lines())),
      format: 'jsonl',
      dependencies: [...dependencies].sort(),
      metadata: { records },
    });
  }
  await progress?.(30);
  async function* ids(table: string, filter: string) {
    let after: string | null = null;
    for (;;) {
      const rows: { id: string }[] = await read(
        async tx =>
          (
            await tx.client.query(
              `SELECT id FROM ${qualified(tx.schema, table)} WHERE ${filter} AND ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT 100`,
              [after],
            )
          ).rows,
      );
      for (const row of rows) {
        after = row.id;
        yield row.id;
      }
      if (rows.length < 100) return;
    }
  }
  for await (const id of ids('tf_agents', 'saved_revision IS NOT NULL AND deleted_at IS NULL')) {
    const agent = await read(async tx => {
      const name = (key: string) => qualified(tx.schema, key);
      return permitted(async () => {
        await requireAgentPermission(tx, actor, id, 'read');
        const {
          rows: [row],
        } = await tx.client.query(
          `SELECT d.revision,d.definition,a.archived_at IS NOT NULL AS archived FROM ${name('tf_agents')} a
          JOIN ${name('tf_agent_saved_revisions')} r ON r.agent_id=a.id AND r.soul_revision=a.saved_revision
          JOIN ${name('tf_agent_definitions')} d ON d.agent_id=a.id AND d.revision=r.definition_revision WHERE a.id=$1`,
          [id],
        );
        const { name: label, instructions, tools, modelFamilyId, responseRule, triggerFilter } = row.definition;
        return {
          id,
          revision: row.revision,
          archived: row.archived,
          definition: { name: label, instructions, tools, modelFamilyId, responseRule, triggerFilter },
        };
      });
    });
    if (agent) await json(`agents/${agent.id}.json`, agent);
  }
  for await (const id of ids('tf_workflows', 'true')) {
    const item = await permitted(() => workflows.definition(workspaceId, actor.userId, id));
    if (!item) continue;
    const { definition, dependencies } = portableWorkflow(item.definition);
    if (dependencies.some(path => path.startsWith('tables/') && !readableTables.has(path))) continue;
    await json(
      `workflows/${id}.json`,
      { id, revision: item.revision, archived: item.archived, definition },
      dependencies,
    );
  }
  await progress?.(55);
  for await (const id of ids('tf_files', "ready AND kind='file' AND trashed_at IS NULL")) {
    if (!files) throw new Error('File storage unavailable');
    const file = await permitted(() => files.read(workspaceId, actor.userId, id));
    if (!file) continue;
    const { sha256, size } = await read(
      async tx =>
        (
          await tx.client.query(
            `SELECT sha256,size FROM ${qualified(tx.schema, 'tf_files')} WHERE id=$1 AND ready AND trashed_at IS NULL`,
            [id],
          )
        ).rows[0],
    );
    const path = `files/${id}`;
    if (zip) {
      const original = await content(path, files.stream(workspaceId, actor.userId, id));
      if (original.bytes !== size || original.sha256 !== sha256) throw new AccessDenied();
    }
    append({
      path,
      format: 'original',
      sha256,
      bytes: size,
      dependencies: [],
      metadata: { id, name: file.name, mediaType: file.mediaType, parentId: file.parentId },
    });
  }
  await progress?.(85);
  if (auditBefore) {
    async function* history() {
      let timestamp: string | null = null;
      let cursor: string | null = null;
      for (;;) {
        const page: Record<string, string>[] = await read(
          async tx =>
            (
              await tx.client.query(
                `SELECT h.id,actor_id AS "actorId",action,target_id AS "targetId",outcome,correlation_id AS "correlationId",
      to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS timestamp
      FROM ${qualified(tx.schema, 'tf_audit_history')} h CROSS JOIN ${qualified(tx.schema, 'tf_audit_policy')}
      WHERE occurred_at < $1::timestamptz AND occurred_at >= greatest(expired_before,$1::timestamptz+${auditMargin}-make_interval(days=>retention_days))
      AND ($2::timestamptz IS NULL OR (occurred_at,h.id)>($2::timestamptz,$3::uuid))
      ORDER BY occurred_at,h.id LIMIT 100`,
                [auditBefore, timestamp, cursor],
              )
            ).rows,
        );
        for (const row of page) {
          timestamp = row.timestamp!;
          cursor = row.id!;
          yield Buffer.from(`${JSON.stringify({ ...row, workspaceId })}\n`);
        }
        if (page.length < 100) return;
      }
    }
    append({ ...(await content('audit.jsonl', history())), format: 'jsonl', dependencies: [] });
  }
  const header = JSON.stringify({
    formatVersion: 1,
    workspaceId,
    encoding: 'UTF-8',
    checksum: 'SHA-256',
    exclusions: [
      'Resources without read permission',
      'Deleted items and previous revisions',
      'Credentials, private bindings, endpoint configuration and execution history',
      'Agent permissions, personal settings and connected services',
      ...(auditBefore
        ? ['Audit events already expired or due to expire within 25 hours of the request']
        : ['Audit history']),
    ],
    dependencies:
      'Resolve paths within this archive. Missing references and requiresSetup items must be configured separately.',
  });
  async function* manifest() {
    yield Buffer.from(`${header.slice(0, -1)},"entries":[`);
    for (const [i, line] of entries.entries()) yield Buffer.from((i ? ',' : '') + line);
    yield Buffer.from(']}');
  }
  return (await content('manifest.json', manifest())).sha256;
}
