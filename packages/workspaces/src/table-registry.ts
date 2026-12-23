import { escapeIdentifier, escapeLiteral } from 'pg';
import { z } from 'zod';
import { inTransaction, type SqlClient } from '@tulipfarm/workspace-storage/provisioning';

const registrySchema = z.object({
  capability: z.enum(['authoring', 'confirmation', 'migration']),
  role: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
  password: z.string().min(24),
});

async function repairRegistryDefaults(client: SqlClient, role: string) {
  const defaults = z.array(z.object({ creator: z.string(), schema: z.string().nullable() })).parse(
    (
      await client.query(
        `
    WITH affected AS (
      SELECT current_user AS creator, 'app'::text AS schema
      UNION SELECT pg_get_userbyid(d.defaclrole), n.nspname
      FROM pg_default_acl d LEFT JOIN pg_namespace n ON n.oid = d.defaclnamespace
      CROSS JOIN LATERAL aclexplode(d.defaclacl) acl
      WHERE d.defaclobjtype IN ('r', 'S', 'f')
        AND (acl.grantee = $1::regrole OR (acl.grantee = 0
          AND (d.defaclnamespace = 0 OR has_schema_privilege($1, n.oid, 'USAGE'))))
    ) SELECT creator, schema FROM affected UNION SELECT creator, NULL::text FROM affected`,
        [role],
      )
    ).rows,
  );
  for (const { creator, schema } of defaults) {
    const scope = schema === null ? '' : `IN SCHEMA ${escapeIdentifier(schema)}`;
    try {
      for (const objects of ['TABLES', 'SEQUENCES', 'ROUTINES']) {
        await client.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${escapeIdentifier(creator)} ${scope}
          REVOKE ALL ON ${objects} FROM ${escapeIdentifier(role)}, PUBLIC`);
      }
    } catch (cause) {
      throw new Error(`Cannot repair registry default privileges for creator ${creator}`, { cause });
    }
  }
}

const authoringWorkspaceColumns = ['id', 'created_by', 'created_at', 'soul_commit', 'soul_bucket', 'soul_key'];

const appHostingAccess: readonly {
  readonly table: string;
  readonly select: readonly string[];
  readonly insert?: readonly string[];
  readonly update?: readonly string[];
}[] = [
  {
    table: 'operation_drafts',
    select: ['id', 'workspace_id', 'owner_id', 'definition', 'sample_result', 'sample_job', 'revision', 'updated_at'],
    update: ['definition', 'sample_result', 'previous_preview', 'sample_job', 'revision', 'updated_at'],
  },
  {
    table: 'operation_preview_usage',
    select: ['user_id', 'free_runs'],
    update: ['free_runs'],
  },
  {
    table: 'app_hostnames',
    select: ['name', 'workspace_id', 'app_id', 'state', 'kind', 'release_id', 'status', 'edge_version', 'claimed_at'],
    insert: ['name', 'workspace_id', 'app_id', 'state'],
    update: ['state', 'kind', 'release_id', 'status', 'edge_version', 'retired_at'],
  },
  {
    table: 'official_skills_bundles',
    select: ['slot', 'bundle_sha256', 'commit_sha', 'manifest_url', 'etag', 'synced_at', 'bundle_json'],
  },
  { table: 'app_preview_hosts', select: ['workspace_id', 'app_id'] },
  { table: 'app_server_owners', select: ['app_id', 'workspace_id'], insert: ['app_id', 'workspace_id'] },
  {
    table: 'app_usage_cursors',
    select: ['workspace_id', 'metered_before'],
    insert: ['workspace_id', 'metered_before'],
    update: ['metered_before'],
  },
];

const columns = (table: string, names: readonly string[]) => names.map(name => `${table}.${name}`);
const hostingColumns = (privilege: 'select' | 'insert' | 'update') =>
  appHostingAccess.flatMap(access => columns(access.table, access[privilege] ?? []));

function registryColumns(capability: z.infer<typeof registrySchema>['capability']) {
  const authoring = capability === 'authoring';
  const credential = authoring ? 'runtime_credential' : `${capability}_credential`;
  return {
    select: [
      ...columns('workspace_storage', ['workspace_id', 'generation', 'stage', credential]),
      ...(authoring ? [...columns('workspaces', authoringWorkspaceColumns), ...hostingColumns('select')] : []),
    ],
    insert: authoring ? hostingColumns('insert') : [],
    update: authoring ? hostingColumns('update') : [],
  };
}

async function reconcileRegistryRelations(
  client: SqlClient,
  role: string,
  allowed: ReturnType<typeof registryColumns>,
) {
  const drift = await client.query(
    `SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) acl
      WHERE c.relnamespace='app'::regnamespace AND c.relkind IN ('r','p','v','m','f','S')
        AND acl.grantee=$1::regrole
    UNION ALL SELECT 1 FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
      CROSS JOIN LATERAL aclexplode(a.attacl) acl
      WHERE c.relnamespace='app'::regnamespace AND c.relkind IN ('r','p','v','m','f')
        AND a.attnum>0 AND NOT a.attisdropped AND acl.grantee=$1::regrole
        AND (acl.is_grantable OR position('.' in c.relname)>0 OR position('.' in a.attname)>0 OR NOT CASE acl.privilege_type
          WHEN 'SELECT' THEN c.relname || '.' || a.attname = ANY($2::text[])
          WHEN 'INSERT' THEN c.relname || '.' || a.attname = ANY($3::text[])
          WHEN 'UPDATE' THEN c.relname || '.' || a.attname = ANY($4::text[])
          ELSE false END)
    LIMIT 1`,
    [role, allowed.select, allowed.insert, allowed.update],
  );
  if (!drift.rowCount) return;
  const name = escapeIdentifier(role);
  await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA app FROM ${name}`);
  await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA app FROM ${name}`);
}

async function verifyRegistryPrivileges(
  client: SqlClient,
  role: string,
  capability: z.infer<typeof registrySchema>['capability'],
  allowed: ReturnType<typeof registryColumns>,
) {
  const violations = await client.query(
    `
    SELECT 'table' AS kind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND (c.relowner = $1::regrole OR (c.relkind IN ('r', 'p', 'v', 'm', 'f')
        AND has_table_privilege($1, c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN'))
        OR (c.relkind = 'S' AND has_sequence_privilege($1, c.oid, 'USAGE,SELECT,UPDATE')))
    UNION ALL
    SELECT 'column' FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
      AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND a.attnum > 0 AND NOT a.attisdropped AND a.attacl IS NOT NULL
      AND (has_column_privilege($1, c.oid, a.attnum,
          'REFERENCES,SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
        OR (has_column_privilege($1, c.oid, a.attnum, 'SELECT') AND NOT (n.nspname = 'app' AND c.relname || '.' || a.attname = ANY($2::text[])))
        OR (has_column_privilege($1, c.oid, a.attnum, 'INSERT') AND NOT (n.nspname = 'app' AND c.relname || '.' || a.attname = ANY($3::text[])))
        OR (has_column_privilege($1, c.oid, a.attnum, 'UPDATE') AND NOT (n.nspname = 'app' AND c.relname || '.' || a.attname = ANY($5::text[]))))
    UNION ALL
    SELECT 'routine' FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
      AND (p.proowner = $1::regrole OR (has_schema_privilege($1, n.oid, 'USAGE') AND has_function_privilege($1, p.oid, 'EXECUTE')))
      AND NOT ($4 = 'authoring' AND p.oid=ANY(ARRAY[
        coalesce(to_regprocedure('app.workspace_member_profiles(uuid,uuid[])'),0::oid),
        coalesce(to_regprocedure('app.workspace_flag_context(uuid)'),0::oid),
        coalesce(to_regprocedure('app.pending_member_profile_events()'),0::oid),
        coalesce(to_regprocedure('app.advance_member_profile_event(uuid,bigint,uuid,uuid)'),0::oid),
        coalesce(to_regprocedure('app.register_model_bundle(text,jsonb)'),0::oid),
        coalesce(to_regprocedure('app.model_bundle(text)'),0::oid),
        coalesce(to_regprocedure('app.replace_github_workflow_subscriptions(uuid,uuid,uuid,integer,jsonb)'),0::oid),
        coalesce(to_regprocedure('app.remove_github_workflow_subscriptions(uuid,uuid,integer)'),0::oid),
        coalesce(to_regprocedure('app.watch_event_wait(uuid,text,uuid,text,text)'),0::oid),
        coalesce(to_regprocedure('app.claim_event_wait(uuid,uuid,text,text)'),0::oid),
        coalesce(to_regprocedure('app.remove_event_wait(uuid,text,uuid)'),0::oid)
      ]) AND p.proowner=(SELECT nspowner FROM pg_namespace WHERE nspname='app')
        AND p.proconfig=ARRAY['search_path=pg_catalog']
        AND NOT has_function_privilege($1,p.oid,'EXECUTE WITH GRANT OPTION'))
    UNION ALL
    SELECT 'schema' FROM pg_namespace n WHERE has_schema_privilege($1, n.oid, 'CREATE')
    UNION ALL
    SELECT 'database' WHERE has_database_privilege($1, current_database(), 'CREATE,TEMPORARY')
    LIMIT 1`,
    [role, allowed.select, allowed.insert, capability, allowed.update],
  );
  if (violations.rowCount) throw new Error('Registry login has ambient privileges outside its capability boundary');
}

export const modelBundleRoutines = ['app.register_model_bundle(text,jsonb)', 'app.model_bundle(text)'] as const;

export async function grantTableRegistryAccess(
  client: SqlClient,
  role: string,
  capability: z.infer<typeof registrySchema>['capability'],
) {
  const name = escapeIdentifier(role);
  const credential = capability === 'authoring' ? 'runtime_credential' : `${capability}_credential`;
  await client.query(`GRANT USAGE ON SCHEMA app TO ${name}`);
  await client.query(
    `GRANT SELECT (workspace_id, generation, stage, ${escapeIdentifier(credential)}) ON app.workspace_storage TO ${name}`,
  );
  if (capability === 'authoring') {
    await client.query(
      `GRANT SELECT (${authoringWorkspaceColumns.map(escapeIdentifier).join(', ')}) ON app.workspaces TO ${name}`,
    );
    for (const access of appHostingAccess) {
      const present = new Set(
        (
          await client.query(
            `SELECT attname FROM pg_catalog.pg_attribute
             WHERE attrelid = pg_catalog.to_regclass($1) AND attnum > 0 AND NOT attisdropped`,
            [`app.${access.table}`],
          )
        ).rows.map(row => (row as { attname: string }).attname),
      );
      const privileges = (['select', 'insert', 'update'] as const).flatMap(privilege => {
        const granted = (access[privilege] ?? []).filter(column => present.has(column));
        return granted.length ? [`${privilege.toUpperCase()} (${granted.map(escapeIdentifier).join(', ')})`] : [];
      });
      if (privileges.length)
        await client.query(`GRANT ${privileges.join(', ')} ON app.${escapeIdentifier(access.table)} TO ${name}`);
    }
    for (const signature of [
      'app.workspace_member_profiles(uuid,uuid[])',
      'app.workspace_flag_context(uuid)',
      'app.pending_member_profile_events()',
      'app.advance_member_profile_event(uuid,bigint,uuid,uuid)',
      'app.replace_github_workflow_subscriptions(uuid,uuid,uuid,integer,jsonb)',
      'app.remove_github_workflow_subscriptions(uuid,uuid,integer)',
      'app.watch_event_wait(uuid,text,uuid,text,text)',
      'app.claim_event_wait(uuid,uuid,text,text)',
      'app.remove_event_wait(uuid,text,uuid)',
      ...modelBundleRoutines,
    ])
      if ((await client.query('SELECT to_regprocedure($1) AS routine', [signature])).rows[0]?.routine) {
        await client.query(`GRANT EXECUTE ON FUNCTION ${signature} TO ${name}`);
      }
  }
  return credential;
}

export async function provisionTableRegistry(client: SqlClient, input: z.input<typeof registrySchema>) {
  const { capability, role, password } = registrySchema.parse(input);
  const name = escapeIdentifier(role);
  const marker = `tulipfarm.table-registry.${capability}`;
  await inTransaction(client, async transaction => {
    await transaction.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 739))', [marker]);
    const existing = (
      await transaction.query(
        `SELECT shobj_description(oid, 'pg_authid') AS marker,
      rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls AS elevated
      FROM pg_roles WHERE rolname = $1`,
        [role],
      )
    ).rows[0];
    if (existing) {
      const row = z.object({ marker: z.string().nullable(), elevated: z.boolean() }).parse(existing);
      if (row.marker !== marker || row.elevated) throw new Error('Unexpected registry role');
    } else {
      await transaction.query(
        `CREATE ROLE ${name} NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT`,
      );
      await transaction.query(`COMMENT ON ROLE ${name} IS ${escapeLiteral(marker)}`);
    }
    if ((await transaction.query('SELECT 1 FROM pg_auth_members WHERE member = $1::regrole', [role])).rowCount) {
      throw new Error('Registry login must not inherit another role');
    }
    const database = z
      .object({ name: z.string() })
      .parse((await transaction.query('SELECT current_database() AS name')).rows[0]).name;
    await transaction.query(`ALTER ROLE ${name} LOGIN NOINHERIT PASSWORD ${escapeLiteral(password)}`);
    await transaction.query(`ALTER ROLE ${name} SET search_path TO pg_catalog`);
    await transaction.query(`REVOKE ALL ON DATABASE ${escapeIdentifier(database)} FROM ${name}`);
    await transaction.query(`GRANT CONNECT ON DATABASE ${escapeIdentifier(database)} TO ${name}`);
    await transaction.query(`REVOKE ALL ON SCHEMA app FROM ${name}; GRANT USAGE ON SCHEMA app TO ${name}`);
    await repairRegistryDefaults(transaction, role);
    const allowed = registryColumns(capability);
    await reconcileRegistryRelations(transaction, role, allowed);
    await transaction.query(`REVOKE ALL ON ALL ROUTINES IN SCHEMA app FROM ${name}`);
    await grantTableRegistryAccess(transaction, role, capability);
    await verifyRegistryPrivileges(transaction, role, capability, allowed);
  });
}
