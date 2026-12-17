import type { Client } from 'pg';

/**
 * Test support only: not run as a test (the runner takes *.test.js) and not shipped (package.json leaves out
 * dist/**\/*.test.*).
 *
 * Gives the application's least-privilege role, civora_core_app, a login and the tests' password, in the PostgreSQL
 * cluster that every test file shares. The test files run in parallel processes, and each used to run CREATE ROLE and
 * ALTER ROLE on its own. Two ALTER ROLE statements on the same role at the same moment fail one of them with "tuple
 * concurrently updated" (XX000). That file's before() hook then failed with its admin connection still open, so its
 * process never exited and the CI job waited for its 20-minute timeout (seen in three runs, 12 to 14 December 2026).
 *
 * Here the statements run in one transaction behind a transaction-level advisory lock, so the test files take turns.
 * Advisory locks belong to one database; every test file takes this one on the same admin database (TEST_DATABASE_URL).
 *
 * The core's first migration (1763683200000) also creates the role, without a login, when it is missing, and it does
 * not take this lock. On a new cluster (every CI run) another test file can be migrating its own database at the same
 * moment, and its CREATE ROLE can come first. CREATE ROLE here then fails with 23505 (the other transaction was still
 * open) or 42710 (it had just committed); either way the role now exists, and ALTER ROLE gives it the login and the
 * password. Seen in both build jobs of PR #54's first run (14 December 2026).
 *
 * On any other failure the admin connection is closed before the error is passed on: the test file's process can then
 * exit, and the runner reports the failed hook instead of waiting for the CI job's timeout. Every caller ends the
 * connection right after this call, so closing it here takes nothing away from them.
 */
export const APP_ROLE_TEST_PASSWORD = 'test-only-civora-core-app';
/** Any constant, the same in every test file; it names the lock in pg_locks. */
const ROLE_LOCK = 0x4349_5652;
/** unique_violation (the other CREATE ROLE was still open) and duplicate_object (it had committed). */
const CREATED_CONCURRENTLY = new Set(['23505', '42710']);

export async function ensureAppRole(admin: Client, password: string = APP_ROLE_TEST_PASSWORD): Promise<void> {
  // The password is written into the statement (ALTER ROLE takes no parameters): test passwords are plain words only.
  if (!/^[A-Za-z0-9-]{8,64}$/.test(password)) throw new Error('a test password is letters, digits and hyphens');
  try {
    await admin.query('begin');
    await admin.query('select pg_advisory_xact_lock($1)', [ROLE_LOCK]);
    const found = await admin.query("select 1 from pg_roles where rolname = 'civora_core_app'");
    if (!found.rowCount) {
      await admin.query('savepoint create_role');
      try {
        await admin.query('create role civora_core_app login nobypassrls');
      } catch (e) {
        if (!CREATED_CONCURRENTLY.has((e as { code?: string }).code ?? '')) throw e;
        await admin.query('rollback to savepoint create_role');
      }
    }
    await admin.query(`alter role civora_core_app login nobypassrls password '${password}'`);
    await admin.query('commit');
  } catch (e) {
    await admin.query('rollback').catch(() => undefined);
    await admin.end().catch(() => undefined);
    throw e;
  }
}
