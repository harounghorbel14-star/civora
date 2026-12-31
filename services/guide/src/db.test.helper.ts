import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Client } from 'pg';
import type { Guide } from './answer/guide';
import { Gateway, type GatewayOptions } from './gateway/gateway';
import { RequestLog } from './gateway/request-log';
import { TemplateStore } from './gateway/templates';
import type { EvalRunner } from './eval/runs';
import type { GuideStore } from './store/guide-store';

/**
 * Test support for the PostgreSQL tests (not a test file itself; left out of the package like the tests): fresh
 * databases with the guide's migrations (corpus and store), the owner's URL and the service account's URL.
 *
 * The roles belong to the whole server, and node --test runs the test files in parallel. Two ALTER ROLE
 * on the same role at the same moment fail with "tuple concurrently updated", so the role is set up under a transaction
 * advisory lock. The admin connection is always closed: an error fails the test file at once instead of leaving an open
 * connection that keeps its process alive.
 */
export const APP_PASSWORD = 'test-only-civora-guide-app';
export const STORE_APP_PASSWORD = 'test-only-civora-guide-store-app';
const ROLE_LOCK = 7_240_410;
const pkg = resolve(__dirname, '..', '..');

export async function freshGuideDatabase(adminUrl: string, prefix: string): Promise<{ dbName: string; ownerUrl: string; appUrl: string }> {
  return freshDatabase(adminUrl, prefix, 'civora_guide_app', APP_PASSWORD);
}

/** A fresh database for the guide store (T2), with its own account: a database apart from the corpus, as in the cell. */
export async function freshStoreDatabase(adminUrl: string, prefix: string): Promise<{ dbName: string; ownerUrl: string; appUrl: string }> {
  return freshDatabase(adminUrl, prefix, 'civora_guide_store_app', STORE_APP_PASSWORD);
}

async function freshDatabase(adminUrl: string, prefix: string, role: string, password: string): Promise<{ dbName: string; ownerUrl: string; appUrl: string }> {
  const dbName = `${prefix}_${Date.now()}_${process.pid}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`create database ${dbName}`);
    await admin.query('begin');
    await admin.query('select pg_advisory_xact_lock($1)', [ROLE_LOCK]);
    await admin.query(`do $$ begin
      if not exists (select from pg_roles where rolname = '${role}') then create role ${role} login nobypassrls; end if;
    end $$`);
    await admin.query(`alter role ${role} login nobypassrls password '${password}'`);
    await admin.query('commit');
  } finally {
    await admin.end();
  }
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  const ownerUrl = u.toString();
  u.username = role;
  u.password = password;
  return { dbName, ownerUrl, appUrl: u.toString() };
}

export function migrate(ownerUrl: string): void {
  run(ownerUrl, 'migrations-public', 'schema_migrations_guide');
}

export function migrateStore(ownerUrl: string): void {
  run(ownerUrl, 'migrations-store', 'schema_migrations_guide_store');
}

function run(ownerUrl: string, dir: string, table: string): void {
  execFileSync(resolve(pkg, 'node_modules', '.bin', 'node-pg-migrate'),
    ['up', '--migrations-dir', dir, '--migration-file-language', 'sql', '--migrations-table', table, '--check-order'],
    { cwd: pkg, env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: 'pipe' });
}

/**
 * Drops a test database once its own connections have gone (at most 5 s), then forces it. A test ends its pools
 * before this, but pg-pool's end() resolves when it has asked each connection to close, not when it has closed. A
 * forced drop in that window terminates a server process that has not yet read the close, which sends its client
 * "terminating connection due to administrator command"; the test's pool, with no 'error' listener, then raises an
 * uncaught exception and node --test fails the file. Seen in the core's tests (PR #85), the same pattern as here.
 */
export async function dropDatabase(adminUrl: string, dbName: string): Promise<void> {
  if (!dbName) return;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    const until = Date.now() + 5000;
    while ((await admin.query('select 1 from pg_stat_activity where datname = $1 and pid <> pg_backend_pid() limit 1', [dbName.toLowerCase()])).rowCount
      && Date.now() < until) {
      await new Promise((r) => setTimeout(r, 20));
    }
    await admin.query(`drop database if exists ${dbName} with (force)`);
  } finally {
    await admin.end();
  }
}

/** A gateway with no model route, as the Tunisian pack has today: every model call is refused. */
export function testGateway(stops?: GatewayOptions['stops']): Gateway {
  return new Gateway({
    routes: [], adapters: new Map(), templates: new TemplateStore(), log: new RequestLog(() => undefined),
    flags: { enabled: async () => true, foreignRoutes: async () => false }, ...(stops ? { stops } : {}),
  });
}

/** For tests of the corpus and retrieval routes only: the Guide, its store and evaluations are not called; any use fails the test. */
export function unusedGuide(): { guide: Guide; guideStore: GuideStore; evals: EvalRunner } {
  const fail = new Proxy({}, { get: () => { throw new Error('the public Guide is not part of this test'); } });
  return { guide: fail as Guide, guideStore: fail as GuideStore, evals: fail as EvalRunner };
}
