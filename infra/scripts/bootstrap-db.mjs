import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { AzureCliCredential } from '@azure/identity';
import pg from 'pg';
import { databaseConfig } from '../../api/config.mjs';
import { migrate } from '../../api/migrate.mjs';

const { Client } = pg;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const schema = 'public';
const ledger = 'workspace_schema_migrations';
// Derived from the actual application SQL, not GRANT ALL or future default grants.
const tableGrants = {
  workspace_users: ['SELECT', 'INSERT', 'UPDATE'],
  workspaces: ['SELECT', 'INSERT', 'DELETE'],
  workspace_members: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  workspace_invitations: ['SELECT', 'INSERT', 'UPDATE'],
  workspace_invite_challenges: ['SELECT', 'INSERT', 'UPDATE'],
  workspace_assessments: ['SELECT', 'INSERT', 'UPDATE'],
  workspace_snapshots: ['SELECT', 'INSERT', 'DELETE'],
  workspace_rate_limits: ['SELECT', 'INSERT', 'UPDATE'],
};
const allTablePrivileges = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'];
const identifier = value => `"${value.replaceAll('"', '""')}"`;
const relation = name => `${identifier(schema)}.${identifier(name)}`;
class OperatorError extends Error {}
let stage = 'configuration';

function requireGuid(name) {
  const value = process.env[name];
  if (!GUID.test(value || '') || value === '00000000-0000-0000-0000-000000000000') {
    throw new OperatorError(`${name} must be supplied privately as a nonempty GUID.`);
  }
  return value.toLowerCase();
}

function assert(condition, message) {
  if (!condition) throw new OperatorError(message);
}

async function transaction(client, callback) {
  await client.query('BEGIN');
  try {
    const result = await callback({ query: (sql, params = []) => client.query(sql, params) });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Database operation and rollback both failed.');
    }
    throw error;
  }
}

function normalizePrincipal(row) {
  return Object.fromEntries(Object.entries(row).map(([key, value]) => [key.toLowerCase(), value]));
}

async function verifyRuntimeRole(client, runtimeRole) {
  const { rows } = await client.query(`
    SELECT r.rolsuper, r.rolcreatedb, r.rolcreaterole, r.rolreplication,
      r.rolbypassrls, r.rolcanlogin,
      EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) AS has_memberships
    FROM pg_roles r WHERE r.rolname = $1
  `, [runtimeRole]);
  const role = rows[0];
  assert(role && role.rolcanlogin && !role.rolsuper && !role.rolcreatedb &&
    !role.rolcreaterole && !role.rolreplication && !role.rolbypassrls && !role.has_memberships,
  'Runtime role is missing or has elevated attributes/inherited memberships. Review it explicitly; privileges will not be widened or ownership reassigned.');
}

async function checkApplicationObjects(client, owner, { complete = false } = {}) {
  const { rows } = await client.query(`
    SELECT c.relname, c.relkind, r.rolname AS owner
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_roles r ON r.oid = c.relowner
    WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
  `, [schema]);
  const expected = new Set([...Object.keys(tableGrants), ledger]);
  assert(rows.every(row => expected.has(row.relname) && row.relkind === 'r' && row.owner === owner),
    'Unexpected public relation or different migration owner. Use the original authorized schema owner; review new SQL objects and grants deliberately.');
  if (complete) {
    assert(rows.length === expected.size, 'Expected application tables/migration ledger are missing.');
  }
}

async function verifyPrivileges(client, runtimeRole) {
  const boundary = (await client.query(`
    SELECT has_database_privilege($1, current_database(), 'CONNECT') AS can_connect,
      has_database_privilege($1, current_database(), 'CREATE') AS can_create_database_objects,
      has_database_privilege($1, current_database(), 'TEMP') AS can_create_temp,
      has_schema_privilege($1, $2, 'USAGE') AS can_use_schema,
      has_schema_privilege($1, $2, 'CREATE') AS can_create_schema_objects,
      (SELECT r.rolname = $1 FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
        WHERE d.datname = current_database()) AS owns_database,
      (SELECT r.rolname = $1 FROM pg_namespace n JOIN pg_roles r ON r.oid = n.nspowner
        WHERE n.nspname = $2) AS owns_schema
  `, [runtimeRole, schema])).rows[0];
  assert(boundary.can_connect && boundary.can_use_schema && !boundary.can_create_database_objects &&
    !boundary.can_create_temp && !boundary.can_create_schema_objects && !boundary.owns_database && !boundary.owns_schema,
  'Runtime database/schema privilege verification failed.');

  for (const name of [...Object.keys(tableGrants), ledger]) {
    const allowed = tableGrants[name] || [];
    for (const privilege of allTablePrivileges) {
      const { rows } = await client.query(`
        SELECT has_table_privilege($1, $2, $3) AS permitted,
          has_table_privilege($1, $2, $4) AS grantable
      `, [runtimeRole, `${schema}.${name}`, privilege, `${privilege} WITH GRANT OPTION`]);
      assert(rows[0].permitted === allowed.includes(privilege) && !rows[0].grantable,
        `Runtime ${name} ${privilege} privilege verification failed.`);
    }
    // Detect inherited/column-level rights too, including a forbidden snapshot UPDATE.
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES']) {
      const { rows } = await client.query(`
        SELECT a.attname,
          has_column_privilege($1, c.oid, a.attnum, $3) AS permitted,
          has_column_privilege($1, c.oid, a.attnum, $4) AS grantable
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        WHERE n.nspname = 'public' AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
      `, [runtimeRole, name, privilege, `${privilege} WITH GRANT OPTION`]);
      for (const column of rows) {
        const permitted = allowed.includes(privilege) ||
          (name === 'workspaces' && privilege === 'UPDATE' && column.attname === 'id');
        assert(column.permitted === permitted && !column.grantable,
          `Runtime ${name} column privilege verification failed.`);
      }
    }
  }
  const functions = await client.query(`
    SELECT has_function_privilege($1, p.oid, 'EXECUTE') AS can_execute,
      r.rolname = $1 AS owns_function
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    JOIN pg_roles r ON r.oid = p.proowner WHERE n.nspname = $2
  `, [runtimeRole, schema]);
  assert(functions.rows.every(row => !row.can_execute && !row.owns_function),
    'Runtime must not own or receive direct execution privileges on application SQL functions.');
}

async function main() {
  const { values } = parseArgs({ options: { apply: { type: 'boolean', default: false } } });
  assert(values.apply, 'No changes made. Obtain database-bootstrap approval and pass --apply.');
  const subscription = requireGuid('AZURE_SUBSCRIPTION_ID');
  const tenantId = requireGuid('AZURE_TENANT_ID');
  const runtimeObjectId = requireGuid('RUNTIME_IDENTITY_OBJECT_ID');
  const runtimeRole = process.env.RUNTIME_DATABASE_ROLE || 'func-ghworksp-dev-0e45';
  assert(/^[a-z][a-z0-9_-]{0,62}$/.test(runtimeRole), 'RUNTIME_DATABASE_ROLE must be a PostgreSQL role name of at most 63 ASCII bytes.');
  const config = await databaseConfig({
    DATABASE_URL: process.env.BOOTSTRAP_DATABASE_URL,
    DATABASE_AUTH: 'managed_identity',
    DATABASE_POOL_MAX: '1',
    ...(process.env.BOOTSTRAP_DATABASE_CA_FILE ? { DATABASE_CA_FILE: process.env.BOOTSTRAP_DATABASE_CA_FILE } : {}),
  });
  assert(config.options.database === 'workspaces' &&
    config.options.host === 'psql-ghworksp-dev-0e45.postgres.database.azure.com' &&
    config.options.port === 5432,
  'BOOTSTRAP_DATABASE_URL must target the approved server, port 5432 and workspaces database.');
  assert(config.options.user !== runtimeRole && config.options.ssl?.rejectUnauthorized === true,
    'Use a separate human operator login and verified TLS, never the runtime login or disabled certificate validation.');

  // An explicit CLI credential selects the supplied subscription/tenant without account set.
  // Runtime code continues to use its existing ManagedIdentityCredential-restricted path.
  const credential = new AzureCliCredential({ subscription, tenantId });
  const connections = [];
  let applied = [];
  let failure;
  async function connect(database) {
    const client = new Client({
      ...config.options,
      database,
      application_name: 'workspace-infrastructure-bootstrap',
      statement_timeout: 60000,
      password: async () => {
        const token = await credential.getToken('https://ossrdbms-aad.database.windows.net/.default');
        assert(Boolean(token?.token), 'No PostgreSQL Entra access token was returned.');
        return token.token;
      },
    });
    connections.push(client);
    await client.connect();
    return client;
  }

  try {
    stage = 'Entra principal mapping in postgres maintenance database';
    // pgaadauth routines must run in postgres, not in the application database.
    const admin = await connect('postgres');
    await admin.query('SELECT pg_advisory_lock(1736210401, 1)');
    const operator = (await admin.query(`
      SELECT current_user AS name, pg_has_role(current_user, 'azure_pg_admin', 'MEMBER') AS is_admin
    `)).rows[0];
    assert(operator.is_admin && operator.name !== runtimeRole,
      'Connect as the configured, separately authorized Entra administrator/operator.');
    const principals = (await admin.query('SELECT * FROM pg_catalog.pgaadauth_list_principals(false)')).rows.map(normalizePrincipal);
    const operatorPrincipal = principals.find(row => row.rolename === operator.name);
    assert(operatorPrincipal && operatorPrincipal.objectid?.toLowerCase() !== runtimeObjectId,
      'Operator/runtime Entra identities must be distinct and the operator must already be mapped.');
    const existing = principals.filter(row => row.rolename === runtimeRole ||
      row.objectid?.toLowerCase() === runtimeObjectId);
    if (existing.length) {
      assert(existing.length === 1 && existing[0].rolename === runtimeRole &&
        existing[0].objectid?.toLowerCase() === runtimeObjectId &&
        existing[0].tenantid?.toLowerCase() === tenantId &&
        existing[0].principaltype === 'service' && Number(existing[0].isadmin) === 0,
      'Existing runtime Entra mapping differs in immutable object ID, tenant, type, name, or admin status; refusing to remap it.');
    } else {
      const role = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [runtimeRole]);
      assert(role.rowCount === 0, 'An unmapped SQL role already has the runtime name; refusing to adopt it.');
      await admin.query(`
        SELECT * FROM pg_catalog.pgaadauth_create_principal_with_oid($1, $2, 'service', false, false)
      `, [runtimeRole, runtimeObjectId]);
    }
    const mapped = (await admin.query('SELECT * FROM pg_catalog.pgaadauth_list_principals(false)')).rows
      .map(normalizePrincipal).filter(row => row.rolename === runtimeRole);
    assert(mapped.length === 1 && mapped[0].objectid?.toLowerCase() === runtimeObjectId &&
      mapped[0].tenantid?.toLowerCase() === tenantId && mapped[0].principaltype === 'service' &&
      Number(mapped[0].isadmin) === 0, 'Runtime immutable Entra principal mapping read-back failed.');
    await verifyRuntimeRole(admin, runtimeRole);

    stage = 'migration-owner and application database boundary';
    const client = await connect(config.options.database);
    const owner = (await client.query('SELECT current_user AS name, session_user AS login')).rows[0];
    assert(owner.name === operator.name && owner.login === operator.name && owner.name !== runtimeRole,
      'Migrations must execute as the same authenticated operator, not SET ROLE to runtime or another owner.');
    const names = { owner: identifier(owner.name), runtime: identifier(runtimeRole), database: identifier(config.options.database) };
    await checkApplicationObjects(client, owner.name);
    await transaction(client, async tx => {
      await tx.query(`GRANT CONNECT ON DATABASE ${names.database} TO ${names.owner}`);
      await tx.query(`REVOKE ALL PRIVILEGES ON DATABASE ${names.database} FROM PUBLIC, ${names.runtime}`);
      await tx.query(`GRANT CONNECT ON DATABASE ${names.database} TO ${names.runtime}`);
      await tx.query(`GRANT USAGE, CREATE ON SCHEMA public TO ${names.owner}`);
      await tx.query(`REVOKE ALL PRIVILEGES ON SCHEMA public FROM PUBLIC, ${names.runtime}`);
      await tx.query(`GRANT USAGE ON SCHEMA public TO ${names.runtime}`);
      for (const kind of ['TABLES', 'SEQUENCES', 'FUNCTIONS']) {
        // Per-schema REVOKE cannot undo global defaults (notably PUBLIC function
        // EXECUTE). Clear both levels for this owner in this dedicated database.
        await tx.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${names.owner} REVOKE ALL ON ${kind} FROM PUBLIC, ${names.runtime}`);
        await tx.query(`ALTER DEFAULT PRIVILEGES FOR ROLE ${names.owner} IN SCHEMA public REVOKE ALL ON ${kind} FROM PUBLIC, ${names.runtime}`);
      }
    });

    stage = 'existing ordered SQL migrations';
    const db = {
      query: (sql, params = []) => client.query(sql, params),
      transaction: callback => transaction(client, callback),
    };
    applied = await migrate(db); // Reuses api/migrate.mjs and its locked ledger, unchanged.
    await checkApplicationObjects(client, owner.name, { complete: true });

    stage = 'explicit runtime grants and privilege verification';
    await transaction(client, async tx => {
      await tx.query(`REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM PUBLIC, ${names.runtime}`);
      await tx.query(`REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM PUBLIC, ${names.runtime}`);
      await tx.query(`REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA public FROM PUBLIC, ${names.runtime}`);
      for (const [table, privileges] of Object.entries(tableGrants)) {
        await tx.query(`GRANT ${privileges.join(', ')} ON TABLE ${relation(table)} TO ${names.runtime}`);
      }
      // SELECT ... FOR UPDATE needs UPDATE on at least one column. The API never
      // changes workspace rows, so do not grant full-table UPDATE.
      await tx.query(`GRANT UPDATE (id) ON TABLE ${relation('workspaces')} TO ${names.runtime}`);
      await verifyRuntimeRole(client, runtimeRole);
      await verifyPrivileges(client, runtimeRole);
      const trigger = (await tx.query(`
        SELECT t.tgenabled, t.tgtype, p.proname, p.prosrc, p.prosecdef, r.rolname AS owner
        FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        JOIN pg_roles r ON r.oid = p.proowner
        WHERE t.tgrelid = 'public.workspace_snapshots'::regclass
          AND t.tgname = 'immutable_workspace_snapshot' AND NOT t.tgisinternal
      `)).rows[0];
      assert(trigger && trigger.tgenabled === 'O' && trigger.tgtype === 19 &&
        trigger.proname === 'reject_workspace_snapshot_update' && !trigger.prosecdef &&
        trigger.owner === owner.name &&
        trigger.prosrc.includes('Published snapshots are immutable; delete and republish instead'),
      'The original enabled BEFORE UPDATE snapshot trigger/function was not confirmed. No trigger is replaced or disabled by this bootstrap.');
    });
  } catch (error) {
    failure = error;
  } finally {
    // Release both connections (and the maintenance advisory lock), even after failure.
    const closed = await Promise.allSettled(connections.map(client => client.end()));
    const errors = closed.filter(result => result.status === 'rejected').map(result => result.reason);
    if (errors.length) failure = new AggregateError([...(failure ? [failure] : []), ...errors], 'Database cleanup failed.');
  }
  if (failure) throw failure;
  console.log(`Applied ${applied.length} existing migration(s); explicit runtime privileges and immutable snapshot trigger verified.`);
  console.log('No runtime DDL, ownership, migration-ledger access, sequence grants, or future-table grants were provided.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    const code = typeof error.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(error.code) ? ` (${error.code})` : '';
    console.error(`Database bootstrap failed during ${stage}${code}.`);
    if (error instanceof OperatorError) console.error(error.message);
    else console.error('Inspect operator access, connectivity, or the failing SQL stage privately. Raw connection details, tokens and server payloads are intentionally not logged.');
    process.exitCode = 1;
  });
}
