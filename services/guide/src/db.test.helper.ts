import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { Client } from 'pg';
import { Gateway } from './gateway/gateway';
import { RequestLog } from './gateway/request-log';
import { TemplateStore } from './gateway/templates';

/**
 * Test support for the PostgreSQL tests (not a test file itself; left out of the package like the tests): a fresh
 * database with the guide's migrations, the owner's URL and the guide account's URL.
 *
 * The role civora_guide_app belongs to the whole server, and node --test runs the test files in parallel. Two ALTER ROLE
 * on the same role at the same moment fail with "tuple concurrently updated", so the role is set up under a transaction
 * advisory lock. The admin connection is always closed: an error fails the test file at once instead of leaving an open
 * connection that keeps its process alive.
 */
export const APP_PASSWORD = 'test-only-civora-guide-app';
const ROLE_LOCK = 7_240_410;
const pkg = resolve(__dirname, '..', '..');

export async function freshGuideDatabase(adminUrl: string, prefix: string): Promise<{ dbName: string; ownerUrl: string; appUrl: string }> {
  const dbName = `${prefix}_${Date.now()}_${process.pid}`;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`create database ${dbName}`);
    await admin.query('begin');
    await admin.query('select pg_advisory_xact_lock($1)', [ROLE_LOCK]);
    await admin.query(`do $$ begin
      if not exists (select from pg_roles where rolname = 'civora_guide_app') then create role civora_guide_app login nobypassrls; end if;
    end $$`);
    await admin.query(`alter role civora_guide_app login nobypassrls password '${APP_PASSWORD}'`);
    await admin.query('commit');
  } finally {
    await admin.end();
  }
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  const ownerUrl = u.toString();
  u.username = 'civora_guide_app';
  u.password = APP_PASSWORD;
  return { dbName, ownerUrl, appUrl: u.toString() };
}

export function migrate(ownerUrl: string): void {
  execFileSync(resolve(pkg, 'node_modules', '.bin', 'node-pg-migrate'),
    ['up', '--migrations-dir', 'migrations-public', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations_guide', '--check-order'],
    { cwd: pkg, env: { ...process.env, DATABASE_URL: ownerUrl }, stdio: 'pipe' });
}

export async function dropDatabase(adminUrl: string, dbName: string): Promise<void> {
  if (!dbName) return;
  const admin = new Client({ connectionString: adminUrl });
  await admin.connect();
  try {
    await admin.query(`drop database if exists ${dbName} with (force)`);
  } finally {
    await admin.end();
  }
}

/** A gateway with no model route, as the Tunisian pack has today: every model call is refused. */
export function testGateway(): Gateway {
  return new Gateway({
    routes: [], adapters: new Map(), templates: new TemplateStore(), log: new RequestLog(() => undefined),
    flags: { enabled: async () => true, foreignRoutes: async () => false },
  });
}
