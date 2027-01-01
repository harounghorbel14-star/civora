import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client } from 'pg';
import { ensureAppRole } from './common/app-role.test.helper';
import { dropTestDatabase } from './common/drop-database.test.helper';

/**
 * The access model of the core's database as a whole (threats T-04, T-20 and T-69; the "RLS presence test" of Phase 2's
 * backlog). Each module's tests check its own tables. This one reads PostgreSQL's catalogue after every migration, so a
 * new table or function that breaks a rule fails here, whoever adds it and whether or not it has a test of its own.
 */
const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..');

/** Tables the request role can read without a row-level policy. Adding one is a decision: say why here. */
const WITHOUT_POLICY: Record<string, string> = {
  'wallet.credential_type': 'public: issuers\' metadata',
  'wallet.issuer': 'public: the trust list',
  'wallet.status_list': 'public: signed status lists',
  'wallet.verifier': 'the register of verifiers: names and keys, no person',
  'wallet.presentation_log': 'NOT public: every institution\'s log is readable by the role (finding S11-7, open)',
};
/** The only columns of iam.person the role writes itself: the person's own row, by policy. */
const PERSON_COLUMNS = ['accessibility', 'preferred_locale', 'updated_at'];

describe('the request role in the database, over every schema', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  const dbName = `access_model_${Date.now()}_${process.pid}`;
  let db: Client;

  before(async () => {
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`create database ${dbName}`);
    await ensureAppRole(admin);
    await admin.end();
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: u.toString() }, stdio: 'pipe' });
    db = new Client({ connectionString: u.toString() });
    await db.connect();
  });
  after(async () => {
    await db?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await dropTestDatabase(admin, dbName);
    await admin.end();
  });

  const names = async (sql: string): Promise<string[]> => (await db.query<{ name: string }>(sql)).rows.map((r) => r.name);
  const OURS = "n.nspname !~ '^pg_' and n.nspname <> 'information_schema'";
  const READS = "(has_table_privilege('civora_core_app', c.oid, 'select') or has_any_column_privilege('civora_core_app', c.oid, 'select'))";

  it('is not a superuser, does not bypass row-level security, owns nothing and has no other role', async () => {
    const r = await db.query("select rolsuper, rolbypassrls, rolcreatedb, rolcreaterole from pg_roles where rolname = 'civora_core_app'");
    assert.deepEqual(r.rows, [{ rolsuper: false, rolbypassrls: false, rolcreatedb: false, rolcreaterole: false }]);
    assert.deepEqual(await names(`select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relowner = 'civora_core_app'::regrole`), []);
    assert.deepEqual(await names("select roleid::regrole::text as name from pg_auth_members where member = 'civora_core_app'::regrole"), []);
  });

  it('every table it can read has a row-level policy, except the ones listed here with a reason', async () => {
    const all = await names(`select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'v', 'm') and ${OURS} and ${READS}`);
    assert.ok(all.length > 30, `only ${all.length} tables: the query is wrong`);
    assert.deepEqual(await names(`select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'v', 'm') and ${OURS} and ${READS} and not c.relrowsecurity order by 1`), Object.keys(WITHOUT_POLICY).sort());
  });

  it('writes to a table directly in three places only; everything else goes through functions', async () => {
    assert.deepEqual(await names(`select n.nspname || '.' || c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where c.relkind in ('r', 'p', 'v') and ${OURS} and (has_table_privilege('civora_core_app', c.oid, 'insert, update, delete, truncate')
        or has_any_column_privilege('civora_core_app', c.oid, 'insert, update')) order by 1`), ['iam.person', 'wallet.credential', 'wallet.presentation_log']);
    assert.deepEqual(await names(`select a.attname as name from pg_attribute a where a.attrelid = 'iam.person'::regclass and a.attnum > 0
      and has_column_privilege('civora_core_app', a.attrelid, a.attnum, 'insert, update') order by 1`), PERSON_COLUMNS, 'a person\'s own preferences only');
  });

  it('every function that runs as the owner fixes its search_path, and nobody may run it by default', async () => {
    const definer = `from pg_proc p join pg_namespace n on n.oid = p.pronamespace where p.prosecdef and ${OURS}`;
    assert.ok((await names(`select p.proname as name ${definer}`)).length > 100);
    assert.deepEqual(await names(`select n.nspname || '.' || p.proname as name ${definer}
      and not exists (select 1 from unnest(coalesce(p.proconfig, '{}')) s where s like 'search_path=pg_catalog%')`), [], 'no fixed search_path');
    assert.deepEqual(await names(`select n.nspname || '.' || p.proname as name ${definer} and has_function_privilege('public', p.oid, 'execute')`), [], 'PUBLIC may run it');
  });
});
