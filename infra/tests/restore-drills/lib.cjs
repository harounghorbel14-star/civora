'use strict';
// Shared by the drill's three databases: what must be the same after a restore, and how the checks report.
const { createHash } = require('node:crypto');
const { createRequire } = require('node:module');
const { resolve } = require('node:path');
const { readFileSync, writeFileSync } = require('node:fs');

const repo = resolve(__dirname, '..', '..', '..');
/** A service's own modules: the drill runs the code that is deployed, not a copy of its queries. */
const service = (name) => {
  const root = resolve(repo, 'services', name);
  const req = createRequire(resolve(root, 'package.json'));
  return { root, dist: (m) => require(resolve(root, 'dist', 'src', m)), dep: (m) => req(m) };
};
const { Client, Pool } = service('core').dep('pg');

const url = (port, db, user, password) => `postgres://${user}:${encodeURIComponent(password)}@127.0.0.1:${port}/${db}`;
async function withClient(u, fn) {
  const c = new Client({ connectionString: u });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

/**
 * Every table of the database, row by row (count and digest), the sequences, and what protects the data: roles and their
 * attributes, owners, grants, row policies, triggers, constraints, functions, extensions. Two servers with the same
 * fingerprint hold the same data under the same rules.
 */
async function fingerprint(c) {
  const out = {};
  const sha = (rows) => createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16);
  const tables = (await c.query(`select quote_ident(n.nspname) || '.' || quote_ident(t.relname) as t from pg_class t join pg_namespace n on n.oid = t.relnamespace
    where t.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') order by 1`)).rows.map((r) => r.t);
  for (const t of tables) {
    const r = (await c.query(`select count(*)::int as n, coalesce(encode(sha256(convert_to(string_agg(x::text, chr(10) order by x::text collate "C"), 'UTF8')), 'hex'), '') as h from ${t} x`)).rows[0];
    out[`table ${t}`] = `${r.n}:${r.h.slice(0, 16)}`;
  }
  const catalogue = {
    roles: `select rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb, rolcanlogin, rolreplication, rolbypassrls, rolpassword from pg_authid where rolname !~ '^pg_' order by 1`,
    extensions: 'select extname, extversion from pg_extension order by 1',
    relations: `select n.nspname, c.relname, c.relkind, c.relrowsecurity, c.relforcerowsecurity, pg_get_userbyid(c.relowner) as owner, c.relacl::text as acl
      from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast') order by 1, 2`,
    policies: 'select schemaname, tablename, policyname, permissive, roles::text, cmd, qual, with_check from pg_policies order by 1, 2, 3',
    functions: `select n.nspname, p.oid::regprocedure::text as f, p.prosecdef, pg_get_userbyid(p.proowner) as owner, p.proacl::text as acl, md5(p.prosrc) as src
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname not in ('pg_catalog', 'information_schema') order by 1, 2`,
    triggers: 'select tgrelid::regclass::text as t, tgname, tgenabled, pg_get_triggerdef(oid) as d from pg_trigger where not tgisinternal order by 1, 2',
    constraints: `select conrelid::regclass::text as t, conname, pg_get_constraintdef(oid) as d from pg_constraint where conrelid <> 0 and connamespace <> 'pg_catalog'::regnamespace order by 1, 2`,
  };
  for (const [k, q] of Object.entries(catalogue)) out[k] = sha((await c.query(q)).rows);
  return out;
}
const differences = (a, b) => [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => a[k] !== b[k]);

/** Checks as the other rehearsals print them; a failed one fails the run but not the checks after it. */
function checker(name) {
  let failed = 0;
  let n = 0;
  const check = async (what, fn) => {
    n++;
    try {
      const note = await fn();
      process.stdout.write(`  PASS [${name}] ${what}${typeof note === 'string' ? ` — ${note}` : ''}\n`);
    } catch (e) {
      failed++;
      process.stdout.write(`  FAIL [${name}] ${what}: ${String(e && e.message).split('\n').slice(0, 6).join(' | ')}\n`);
    }
  };
  return { check, done: () => { process.stdout.write(`  ${n - failed}/${n} [${name}]\n`); process.exitCode = failed ? 1 : 0; } };
}
const save = (file, o) => writeFileSync(file, JSON.stringify(o), { mode: 0o600 });
const load = (file) => JSON.parse(readFileSync(file, 'utf8'));

module.exports = { repo, service, Client, Pool, url, withClient, fingerprint, differences, checker, save, load };
