import { uuidSchema, type AuthorizationTransaction, type HumanActor } from '@tulipfarm/access';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';

export type SavedToolRow = { id: string; turn_id?: string; tool: string; call?: unknown; output?: unknown };

export type SavedToolLookup = {
  relation: string;
  keys: (row: SavedToolRow) => readonly string[];
  read: (
    table: (name: string) => string,
    keys: readonly string[],
    actor: HumanActor | undefined,
    commonVersion: number,
  ) => { text: string; values: unknown[] };
};

export type SavedToolRecords = {
  find: (lookup: SavedToolLookup, key: string) => Promise<Record<string, unknown> | undefined>;
};

const recordKey = (key: string) => (uuidSchema.safeParse(key).success ? key.toLowerCase() : key);

export function savedToolRecords(
  tx: AuthorizationTransaction,
  actor: HumanActor | undefined,
  rows: readonly SavedToolRow[],
): SavedToolRecords {
  const table = (name: string) => qualified(tx.schema, name);
  const loaded = new Map<SavedToolLookup, Map<string, Record<string, unknown> | undefined>>();
  return {
    async find(lookup, requested) {
      const key = recordKey(requested);
      const records = loaded.get(lookup) ?? new Map<string, Record<string, unknown> | undefined>();
      if (records.has(key)) return records.get(key);
      const keys = [...new Set([key, ...rows.flatMap(row => lookup.keys(row).map(recordKey))])];
      const query = lookup.read(table, keys, actor, Number('commonVersion' in tx ? tx.commonVersion : 0) || 0);
      const found = (await relationInstalled(tx.client, table(lookup.relation)))
        ? (await tx.client.query(query.text, query.values)).rows
        : [];
      for (const item of keys) records.set(item, undefined);
      for (const row of found) records.set(row.key, row);
      loaded.set(lookup, records);
      return records.get(key);
    },
  };
}
