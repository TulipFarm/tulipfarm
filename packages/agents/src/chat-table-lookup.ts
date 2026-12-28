import type { HumanActor, SourceDependency } from '@tulipfarm/access';
import { withHuman } from './saved-policy.ts';
import { relation, type AgentStorage } from './store.ts';
import type { createAgentRecordTools } from './record-tools.ts';
import { unpublishedTableSignal } from './unpublished-table-signal.ts';
import { tasksTableId } from './task-reminders.ts';

export const tableMissScope =
  'Report only that no table matched among the tables visible to you. This does not establish whether the table exists or is ready elsewhere in the workspace. Do not infer a permission denial.';

const tableSources = (tables: readonly VisibleTable[]) =>
  tables.map(table => ({ kind: 'table-schema' as const, tableId: table.id, revision: table.savedRevision }));

const missingTableInstruction = (close: readonly VisibleTable[]) =>
  `${tableMissScope} Write nothing. ${close.length ? `Ask whether they meant one of these visible tables: ${quoted(close.map(table => table.name))}.` : 'Ask them to confirm the table name or team.'} Never show the person a table ID or ask them for one.`;

export const tableWords = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

export function namesTable(texts: readonly string[], label: string) {
  const name = tableWords(label);
  if (!name) return false;
  const names = name.endsWith('s') && name.length > 1 ? [name, name.slice(0, -1).trimEnd()] : [name];
  return texts.some(text => {
    const padded = ` ${tableWords(text)} `;
    return names.some(candidate => padded.includes(` ${candidate} `) || padded.includes(` ${candidate}s `));
  });
}

const namesTasksTable = (texts: readonly string[]) => texts.some(text => /\btasks? table\b/.test(tableWords(text)));

export function matchesTableName(filter: string, label: string) {
  return namesTable([label], filter) || namesTable([filter], label);
}

type VisibleTable = { id: string; name: string; owningTeamId: string; savedRevision: string; maintenance: boolean };
type Records = Pick<ReturnType<typeof createAgentRecordTools>, 'list'>;

const listedTable = (table: VisibleTable, teams: ReadonlyMap<string, string>) => ({
  id: table.id,
  name: table.name,
  team: teams.get(table.owningTeamId) ?? null,
});
const quoted = (names: readonly string[]) => names.map(name => `"${name}"`).join(', ');
const exactName = (name: string) => name.trim().replace(/\s+/gu, ' ').toLowerCase();

const importInto = /\b(?:import|load|add|put|copy|paste|insert)\b[^.!?\r\n]*\b(?:into|to)\s+\S/iu;

function importDestinations(texts: readonly string[], tables: readonly CatalogTable[]) {
  const known = new Set(tables.flatMap(table => [table.id, exactName(table.name)]));
  return texts.flatMap(text => {
    const declared =
      /\b(?:(?:into|to)\s+(?:the\s+)?(?:existing\s+)?(?:table\s+)?|(?:use\s+(?:the\s+)?(?:existing\s+)?table|table)\s+)(?:(?:named|called)\s+)?(.+)/isu
        .exec(text)?.[1]
        ?.trim();
    const destination = declared ?? text.trim();
    if (!destination) return [];
    const quoted = /^(["'`])(.+?)\1(?:$|[\s.,!?;:])/u.exec(destination);
    if (quoted) return [quoted[2]!];
    const candidates = [destination];
    for (const boundary of destination.matchAll(/[.,;!?:\r\n]|\s+(?:and\s+then|please|thanks)\b/giu)) {
      const candidate = destination.slice(0, boundary.index).trim();
      if (candidate) candidates.push(candidate);
    }
    const exact = candidates
      .sort((a, b) => b.length - a.length)
      .flatMap(candidate => [candidate, candidate.replace(/\s+table$/iu, '')])
      .find(candidate => known.has(exactName(candidate)));
    return exact ? [exact] : declared ? [destination] : [];
  });
}

function mostSpecific(tables: readonly VisibleTable[]) {
  return tables.filter(
    table =>
      !tables.some(
        other =>
          tableWords(other.name) !== tableWords(table.name) &&
          tableWords(other.name).length > tableWords(table.name).length &&
          namesTable([other.name], table.name),
      ),
  );
}

function closeTables<T extends { name: string }>(tables: readonly T[], message: string, limit = 5) {
  const said = new Set(tableWords(message).split(' '));
  const titles = tables.map(table => new Set(tableWords(table.name).split(' ')));
  const uses = new Map<string, number>();
  for (const title of titles) for (const word of title) uses.set(word, (uses.get(word) ?? 0) + 1);
  return tables
    .map((table, index) => {
      const shared = [...titles[index]!].filter(word => word.length > 2 && said.has(word));
      return { table, shared: shared.length, score: shared.reduce((sum, word) => sum + 1 / uses.get(word)!, 0) };
    })
    .filter(item => item.shared > 0)
    .sort((a, b) => b.score - a.score || a.table.name.localeCompare(b.table.name))
    .slice(0, limit)
    .map(item => item.table);
}

type Tx = Parameters<Parameters<typeof withHuman>[4]>[0];
type CatalogTable = { id: string; name: string };

const catalogTables = async (tx: Tx) =>
  (
    await tx.client.query<CatalogTable>(
      `SELECT id,display_name AS name FROM ${relation(tx, 'tf_table_catalog')} WHERE archived_at IS NULL`,
    )
  ).rows;

async function visibleTables(records: Records, workspaceId: string, actor: HumanActor, ids: readonly string[]) {
  if (!ids.length) return [];
  const visible: VisibleTable[] = [];
  let after: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const listed = await records.list(workspaceId, actor, { limit: 100, ids, ...(after && { after }) });
    visible.push(...listed.tables);
    if (!listed.nextCursor) break;
    after = listed.nextCursor;
  }
  const byId = new Map(visible.map(table => [table.id, table]));
  return ids.flatMap(id => byId.get(id) ?? []);
}

async function closeVisibleTables(
  records: Records,
  workspaceId: string,
  actor: HumanActor,
  catalog: readonly CatalogTable[],
  text: string,
) {
  const ranked = closeTables(catalog, text, 20);
  return (
    await visibleTables(
      records,
      workspaceId,
      actor,
      ranked.map(table => table.id),
    )
  ).slice(0, 5);
}

const ownerTeams = async (runtime: AgentStorage, workspaceId: string, actor: HumanActor, teamIds: readonly string[]) =>
  teamIds.length
    ? await withHuman(
        runtime,
        workspaceId,
        actor,
        'read',
        async tx =>
          new Map(
            (
              await tx.client.query<{ id: string; name: string }>(
                `SELECT id,name FROM ${relation(tx, 'tf_teams')} WHERE id=ANY($1::uuid[])`,
                [[...new Set(teamIds)]],
              )
            ).rows.map(row => [row.id, row.name] as const),
          ),
      )
    : new Map<string, string>();

type Definitions = {
  tables: { id: string; definition: { label: string; owningTeamId: string } }[];
  archivedTables?: readonly unknown[];
};

export async function chatTableDefinitions<T extends Definitions>(
  runtime: AgentStorage,
  records: Records,
  workspaceId: string,
  actor: HumanActor,
  name: string | undefined,
  result: T,
  sources: SourceDependency[],
) {
  const ownerIds = result.tables.map(table => table.definition.owningTeamId);
  const teams = await ownerTeams(runtime, workspaceId, actor, ownerIds);
  const tables = result.tables.map(table => ({ ...table, team: teams.get(table.definition.owningTeamId) ?? null }));
  const rule = 'Never show the person a table ID or ask them for one.';
  if (!name) return { ...result, tables };
  if (!tables.length) {
    if (result.archivedTables?.length) return { ...result, tables };
    const catalog = await withHuman(runtime, workspaceId, actor, 'read', catalogTables);
    const close = await closeVisibleTables(records, workspaceId, actor, catalog, name);
    sources.push(...tableSources(close));
    const closeTeams = await ownerTeams(
      runtime,
      workspaceId,
      actor,
      close.map(table => table.owningTeamId),
    );
    return {
      ...result,
      tables,
      similar: close.map(table => listedTable(table, closeTeams)).map(({ name, team }) => ({ name, team })),
      instruction: missingTableInstruction(close),
    };
  }
  const labels = new Set(tables.map(table => tableWords(table.definition.label)));
  if (tables.length > 1 && labels.size === 1)
    return {
      ...result,
      tables,
      instruction: `${tables.length} tables are called "${tables[0]!.definition.label}". Unless the person already said which, write nothing and ask them which one they mean, telling the tables apart by team or fields. ${rule}`,
    };
  return { ...result, tables };
}

export function removesPreviousRow(request: string) {
  return /^(?:please )?(?:delete|remove) (?:it|that (?:row|record|order))(?: now)?[.!?]*$/i.test(request.trim());
}

export function addsToPreviousTable(request: string) {
  return /^(?:please )?(?:add|insert|create) [^.!?]+\b(?:in|into|to|on) (?:it|(?:that|this|the same) table)[.!?]*$/i.test(
    request.trim(),
  );
}

export async function guessedChatTable(
  runtime: AgentStorage,
  records: Records,
  workspaceId: string,
  actor: HumanActor,
  origin: { conversationId: string; previousTableId?: string },
  tableId: string,
  write: boolean,
  requireNamed = false,
) {
  const found = await withHuman(runtime, workspaceId, actor, 'read', async tx =>
    Boolean(
      (
        await tx.client.query(`SELECT 1 FROM ${relation(tx, 'tf_table_catalog')} WHERE id=$1 AND archived_at IS NULL`, [
          tableId,
        ])
      ).rowCount,
    ),
  );
  if (found && !write) return null;
  const { catalog, tasks, messages, approvedIds, createdHere } = await withHuman(
    runtime,
    workspaceId,
    actor,
    'read',
    async tx => ({
      catalog: await catalogTables(tx),
      tasks: await tasksTableId(tx),
      messages: (
        await tx.client.query<{ text: string; sequence: number }>(
          `SELECT p.text,m.sequence FROM ${relation(tx, 'tf_conversation_parts')} p JOIN ${relation(tx, 'tf_conversation_messages')} m ON m.id=p.message_id AND m.conversation_id=p.conversation_id WHERE p.conversation_id=$1 AND m.author_kind='human' AND p.text IS NOT NULL ORDER BY m.sequence`,
          [origin.conversationId],
        )
      ).rows,
      approvedIds: requireNamed
        ? ((
            await tx.client.query<{ ids: string[] }>(
              `SELECT ARRAY(SELECT DISTINCT plan->'input'->>'tableId' FROM jsonb_array_elements(p.manifest->'plans') plan WHERE plan->'input'->>'kind' IN ('schema','import')) AS ids FROM ${relation(tx, 'tf_table_proposals')} p JOIN ${relation(tx, 'tf_table_proposal_decisions')} d ON d.proposal_id=p.id AND d.digest=p.digest AND d.membership_id=p.membership_id WHERE p.conversation_id=$1 AND p.membership_id=$2 AND p.user_id=$3 AND p.redacted_at IS NULL AND d.decision='approve' ORDER BY d.created_at DESC,p.created_at DESC LIMIT 1`,
              [origin.conversationId, actor.membershipId, actor.userId],
            )
          ).rows[0]?.ids ?? [])
        : [],
      createdHere:
        requireNamed &&
        Boolean(
          (
            await tx.client.query(
              `SELECT 1 FROM ${relation(tx, 'tf_table_proposal_receipts')} r JOIN ${relation(tx, 'tf_table_proposals')} p ON p.id=r.proposal_id WHERE r.table_id::text=$4 AND r.receipt->>'status'='completed' AND p.conversation_id=$1 AND p.membership_id=$2 AND p.user_id=$3 AND p.redacted_at IS NULL AND EXISTS(SELECT 1 FROM jsonb_array_elements(p.manifest->'plans') plan WHERE plan->'input'->>'tableId'=r.table_id::text AND plan->'input'->>'kind'='schema' AND plan->'input'->>'expectedRevision' IS NULL) LIMIT 1`,
              [origin.conversationId, actor.membershipId, actor.userId, tableId],
            )
          ).rowCount,
        ),
    }),
  );
  const lastSequence = messages.at(-1)?.sequence;
  const latest = messages.filter(message => message.sequence === lastSequence).map(message => message.text);
  const destinations = requireNamed ? importDestinations(latest, catalog) : [];
  const texts = messages.map(message => message.text);
  const chosen = catalog.find(table => table.id === tableId);
  const visible = await visibleTables(
    records,
    workspaceId,
    actor,
    catalog
      .filter(
        table =>
          table.id === tableId ||
          table.id === origin.previousTableId ||
          approvedIds.includes(table.id) ||
          destinations.some(name => exactName(name) === table.id) ||
          namesTable(texts, table.name) ||
          (chosen && tableWords(table.name) === tableWords(chosen.name)),
      )
      .map(table => table.id),
  );
  const teams = await ownerTeams(
    runtime,
    workspaceId,
    actor,
    visible.map(table => table.owningTeamId),
  );
  const sources = tableSources;
  const saysTable = (texts: readonly string[], table: CatalogTable) =>
    table.id === tasks ? namesTasksTable(texts) : namesTable(texts, table.name);
  const named = (texts: readonly string[]) => mostSpecific(visible.filter(table => saysTable(texts, table)));
  const target = found ? visible.find(table => table.id === tableId) : undefined;
  const latestNamed = requireNamed
    ? visible.filter(table =>
        (destinations.length ? destinations : latest).some(
          name => exactName(name) === exactName(table.name) || exactName(name) === table.id,
        ),
      )
    : named(latest);
  const hasDestination = destinations.length > 0 || catalog.some(table => saysTable(latest, table));
  const usingCreated =
    createdHere &&
    Boolean(target) &&
    !latestNamed.length &&
    (saysTable(latest, target!) ||
      (!catalog.some(table => table.id !== target!.id && saysTable(latest, table)) &&
        !latest.some(text => importInto.test(text))));
  const usingApproved =
    usingCreated || (requireNamed && !hasDestination && !latestNamed.length && approvedIds.length === 1);
  const followUp =
    !requireNamed &&
    origin.previousTableId &&
    latest.length === 1 &&
    (removesPreviousRow(latest[0]!) || addsToPreviousTable(latest[0]!));
  const matches = followUp
    ? visible.filter(table => table.id === origin.previousTableId)
    : requireNamed
      ? usingApproved
        ? visible.filter(table => table.id === (usingCreated ? tableId : approvedIds[0]))
        : latestNamed
      : latestNamed.length
        ? latestNamed
        : named(messages.map(message => message.text));
  if (!target) {
    const unpublished = await unpublishedTableSignal(runtime, workspaceId, actor, tableId);
    if (unpublished) return { result: unpublished, sources: [] };
  }
  if (found && !target && !requireNamed) return null;
  if (!requireNamed && !followUp && target && !namesTable(latest, target.name) && !latestNamed.length) return null;
  if (
    target &&
    (requireNamed || followUp ? matches.some(table => table.id === target.id) : namesTable(latest, target.name))
  ) {
    const nameKey = requireNamed ? exactName : tableWords;
    const sameName = visible.filter(table => nameKey(table.name) === nameKey(target.name));
    const team = teams.get(target.owningTeamId);
    const byId = requireNamed && [...destinations, ...latest].some(name => exactName(name) === target.id);
    if (sameName.length < 2 || usingApproved || byId || (team && namesTable(latest, team))) {
      if (requireNamed && target.maintenance)
        return {
          result: {
            error: 'table-not-ready',
            tables: [listedTable(target, teams)],
            instruction: `No proposal was created: "${target.name}" is not ready. Tell the person and do not import into another table.`,
          },
          sources: sources([target]),
        };
      return null;
    }
    return {
      result: {
        error: 'table-ambiguous',
        tables: sameName.map(table => listedTable(table, teams)),
        instruction: `${sameName.length} tables are called "${target.name}" and the person did not say which, so nothing was written. Ask them which one they mean, telling the tables apart by their team or their fields. Never ask for a table ID.`,
      },
      sources: sources(sameName),
    };
  }
  const names = [...new Set(matches.map(table => (requireNamed ? exactName : tableWords)(table.name)))];
  const prefix = target
    ? `Nothing was written: the person did not name "${target.name}", the table you used. Never ask the person for a table ID.`
    : `The supplied ID did not resolve. ${tableMissScope} Never invent a table ID or ask the person for one.`;
  if (matches.length === 1) {
    const [table] = matches as [VisibleTable];
    return {
      result: {
        error: 'table-not-found',
        tables: [listedTable(table, teams)],
        instruction: `${prefix} The person named "${table.name}", whose table ID is ${table.id}. Call this tool again with that tableId; read its fields with schema.inspect first if you have not.`,
      },
      sources: sources(matches),
    };
  }
  if (matches.length > 1 && names.length === 1)
    return {
      result: {
        error: 'table-ambiguous',
        tables: matches.map(table => listedTable(table, teams)),
        instruction: `${prefix} ${matches.length} tables are called "${matches[0]!.name}". Write nothing yet. Ask the person which one they mean, telling the tables apart by their team or their fields, never by ID.`,
      },
      sources: sources(matches),
    };
  if (matches.length > 1)
    return {
      result: {
        error: 'table-not-found',
        tables: matches.map(table => listedTable(table, teams)),
        instruction: `${prefix} The person named these tables: ${quoted(matches.map(table => table.name))}. Use the ID of the one this change is for and call this tool again.`,
      },
      sources: sources(matches),
    };
  const close = await closeVisibleTables(records, workspaceId, actor, catalog, latest.join(' '));
  const closeTeams = await ownerTeams(
    runtime,
    workspaceId,
    actor,
    close.map(table => table.owningTeamId),
  );
  return {
    result: {
      error: 'table-not-found',
      tables: close.map(table => listedTable(table, closeTeams)),
      instruction: `${target ? `${prefix} ` : ''}${missingTableInstruction(close)}`,
    },
    sources: sources(close),
  };
}
