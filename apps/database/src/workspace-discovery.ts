import { escapeIdentifier, type Client } from 'pg';
import { inTransaction, workspaceNames } from '@tulipfarm/workspace-storage/provisioning';

export async function reconcileWorkspaceDiscovery(client: Client) {
  const owner = (
    await client.query(
      "SELECT pg_get_userbyid(proowner) AS name FROM pg_proc WHERE oid = to_regprocedure('app.discovery_stage()')",
    )
  ).rows[0]?.name;
  if (!owner) return;
  const pending = await client.query(`SELECT workspace_id FROM app.workspace_storage s
    WHERE stage = 'ready' AND NOT EXISTS (
      SELECT FROM pg_trigger t JOIN pg_class r ON r.oid=t.tgrelid JOIN pg_namespace n ON n.oid=r.relnamespace
      WHERE n.nspname='ws_' || replace(s.workspace_id::text,'-','') AND r.relname='tf_memberships'
      AND t.tgname='discovery_member' AND t.tgfoid='app.discovery_change()'::regprocedure AND t.tgenabled IN ('O','A')
    ) ORDER BY workspace_id`);
  const role = escapeIdentifier(owner);
  for (const { workspace_id: id } of pending.rows) {
    const schema = escapeIdentifier(workspaceNames(id).schema);
    await inTransaction(client, async tx => {
      const ready = await tx.query(
        "SELECT 1 FROM app.workspace_storage WHERE workspace_id=$1 AND stage='ready' FOR UPDATE",
        [id],
      );
      if (!ready.rowCount) return;
      await tx.query(`GRANT USAGE ON SCHEMA ${schema} TO ${role}`);
      await tx.query(`GRANT SELECT, TRIGGER ON ${schema}.tf_memberships TO ${role}`);
      await tx.query("UPDATE app.workspace_storage SET stage='ready' WHERE workspace_id=$1", [id]);
    });
  }
}
