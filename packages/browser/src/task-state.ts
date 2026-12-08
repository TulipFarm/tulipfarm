import { z } from 'zod';
import { compactEnvelopeSchema, decrypt, encryptCompact, type Keyring } from '@tulipfarm/keyring';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import { browserSiteStateSchema, type BrowserSiteState } from './contracts.ts';
import {
  MAX_BROWSER_LOGIN_BYTES,
  browserLoginKeyringSchema,
  type BrowserLoginKeyring,
  type BrowserLoginsRuntime,
} from './logins.ts';

export const TASK_BROWSER_STATE_INACTIVITY_DAYS = 30;
export const TASK_BROWSER_STATE_DONE_RETENTION_DAYS = 7;

const inactivityMs = TASK_BROWSER_STATE_INACTIVITY_DAYS * 86_400_000;
const doneRetentionMs = TASK_BROWSER_STATE_DONE_RETENTION_DAYS * 86_400_000;

export type TaskBrowserStateKey = {
  tableId: string;
  rowId: string;
  sponsorMembershipId: string;
};

export type TaskBrowserStateOptions = {
  runtime: BrowserLoginsRuntime;
  keyring: BrowserLoginKeyring | (() => BrowserLoginKeyring);
  now?: () => Date;
};

const rowSchema = z.object({
  table_id: z.uuid(),
  row_id: z.uuid(),
  sponsor_membership_id: z.uuid(),
  state: z.unknown(),
  version: z.number().int(),
  last_activity_at: z.union([z.date(), z.string()]).transform(v => new Date(v)),
  done_at: z
    .union([z.date(), z.string()])
    .nullable()
    .transform(v => (v === null ? null : new Date(v))),
});

function associatedData(
  workspaceId: string,
  tableId: string,
  rowId: string,
  sponsorMembershipId: string,
  version: number,
) {
  return Buffer.from(
    JSON.stringify(['task-browser-state-v1', workspaceId, tableId, rowId, sponsorMembershipId, version]),
  );
}

function stateCipher(input: TaskBrowserStateOptions['keyring']) {
  let ring: Keyring | undefined;
  function keys(): Keyring | null {
    if (ring) return ring;
    try {
      const parsed = browserLoginKeyringSchema.parse(typeof input === 'function' ? input() : input);
      const key = parsed.keys[parsed.activeKeyId];
      if (!key) return null;
      ring = {
        keyId: parsed.activeKeyId,
        key: Buffer.from(key, 'hex'),
        previous: new Map(
          Object.entries(parsed.keys)
            .filter(([id]) => id !== parsed.activeKeyId)
            .map(([id, hex]) => [id, Buffer.from(hex, 'hex')]),
        ),
      };
      return ring;
    } catch {
      return null;
    }
  }
  return {
    enabled: () => keys() !== null,
    encrypt(
      workspaceId: string,
      key: TaskBrowserStateKey,
      version: number,
      state: BrowserSiteState,
    ): ReturnType<typeof encryptCompact> | null {
      const active = keys();
      if (!active) return null;
      const serialized = JSON.stringify(browserSiteStateSchema.parse(state));
      if (Buffer.byteLength(serialized) > MAX_BROWSER_LOGIN_BYTES) return null;
      return encryptCompact(
        serialized,
        active,
        associatedData(workspaceId, key.tableId, key.rowId, key.sponsorMembershipId, version),
      );
    },
    decrypt(workspaceId: string, row: z.infer<typeof rowSchema>): BrowserSiteState | null {
      const active = keys();
      if (!active) return null;
      try {
        const plain = decrypt(
          compactEnvelopeSchema.parse(row.state),
          active,
          associatedData(workspaceId, row.table_id, row.row_id, row.sponsor_membership_id, row.version),
        );
        return browserSiteStateSchema.parse(JSON.parse(plain));
      } catch {
        return null;
      }
    },
  };
}

async function tableInstalled(tx: {
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };
  schema: string;
}) {
  const { rows } = await tx.client.query(`SELECT to_regclass($1) AS name`, [
    qualified(tx.schema, 'tf_task_browser_state'),
  ]);
  return Boolean((rows[0] as { name?: string | null } | undefined)?.name);
}

export function createTaskBrowserState(options: TaskBrowserStateOptions) {
  const { runtime } = options;
  const cipher = stateCipher(options.keyring);
  const clock = options.now ?? (() => new Date());

  return {
    enabled: () => cipher.enabled(),

    async save(
      workspaceId: string,
      input: TaskBrowserStateKey & { state: BrowserSiteState },
      at: Date = clock(),
    ): Promise<'saved' | 'skipped'> {
      if (!cipher.enabled()) return 'skipped';
      const parsed = browserSiteStateSchema.parse(input.state);
      if (!parsed.cookies.length && !parsed.origins.length) return 'skipped';
      return runtime.transaction(workspaceId, commonCompatibility, async tx => {
        if (!(await tableInstalled(tx))) return 'skipped';
        const tbl = qualified(tx.schema, 'tf_task_browser_state');
        const current = await tx.client.query<{ version: number }>(
          `SELECT version FROM ${tbl} WHERE table_id=$1 AND row_id=$2 FOR UPDATE`,
          [input.tableId, input.rowId],
        );
        const version = (current.rows[0]?.version ?? 0) + 1;
        const envelope = cipher.encrypt(workspaceId, input, version, parsed);
        if (!envelope) return 'skipped';
        await tx.client.query(
          `INSERT INTO ${tbl}(table_id,row_id,sponsor_membership_id,state,version,saved_at,last_activity_at,done_at)
           VALUES($1,$2,$3,$4,$5,$6,$6,NULL)
           ON CONFLICT (table_id, row_id) DO UPDATE SET
             sponsor_membership_id=EXCLUDED.sponsor_membership_id,
             state=EXCLUDED.state,
             version=EXCLUDED.version,
             saved_at=EXCLUDED.saved_at,
             last_activity_at=EXCLUDED.last_activity_at`,
          [input.tableId, input.rowId, input.sponsorMembershipId, JSON.stringify(envelope), version, at],
        );
        return 'saved';
      });
    },

    async load(workspaceId: string, key: TaskBrowserStateKey, at: Date = clock()): Promise<BrowserSiteState | null> {
      if (!cipher.enabled()) return null;
      return runtime.transaction(workspaceId, commonCompatibility, async tx => {
        if (!(await tableInstalled(tx))) return null;
        const tbl = qualified(tx.schema, 'tf_task_browser_state');
        const result = await tx.client.query(
          `SELECT table_id,row_id,sponsor_membership_id,state,version,last_activity_at,done_at
           FROM ${tbl} WHERE table_id=$1 AND row_id=$2 FOR UPDATE`,
          [key.tableId, key.rowId],
        );
        if (!result.rows[0]) return null;
        const row = rowSchema.parse(result.rows[0]);
        const inactive = at.getTime() - row.last_activity_at.getTime() > inactivityMs;
        const doneExpired = row.done_at !== null && at.getTime() - row.done_at.getTime() > doneRetentionMs;
        if (row.sponsor_membership_id !== key.sponsorMembershipId || inactive || doneExpired) {
          await tx.client.query(`DELETE FROM ${tbl} WHERE table_id=$1 AND row_id=$2`, [key.tableId, key.rowId]);
          return null;
        }
        const decrypted = cipher.decrypt(workspaceId, row);
        if (!decrypted) {
          await tx.client.query(`DELETE FROM ${tbl} WHERE table_id=$1 AND row_id=$2`, [key.tableId, key.rowId]);
          return null;
        }
        await tx.client.query(`UPDATE ${tbl} SET last_activity_at=$3 WHERE table_id=$1 AND row_id=$2`, [
          key.tableId,
          key.rowId,
          at,
        ]);
        return decrypted;
      });
    },

    async wipe(workspaceId: string, key: { tableId: string; rowId: string }): Promise<void> {
      await runtime.transaction(workspaceId, commonCompatibility, async tx => {
        if (!(await tableInstalled(tx))) return;
        await tx.client.query(
          `DELETE FROM ${qualified(tx.schema, 'tf_task_browser_state')} WHERE table_id=$1 AND row_id=$2`,
          [key.tableId, key.rowId],
        );
      });
    },

    async sweepExpired(workspaceId: string, at: Date = clock()): Promise<number> {
      const inactiveBefore = new Date(at.getTime() - inactivityMs);
      const doneBefore = new Date(at.getTime() - doneRetentionMs);
      return runtime.transaction(workspaceId, commonCompatibility, async tx => {
        if (!(await tableInstalled(tx))) return 0;
        const result = await tx.client.query(
          `DELETE FROM ${qualified(tx.schema, 'tf_task_browser_state')}
           WHERE last_activity_at < $1 OR (done_at IS NOT NULL AND done_at < $2)`,
          [inactiveBefore, doneBefore],
        );
        return result.rowCount ?? 0;
      });
    },
  };
}

export type TaskBrowserStateStore = ReturnType<typeof createTaskBrowserState>;
