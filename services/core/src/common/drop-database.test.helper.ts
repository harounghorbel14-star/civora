import type { Client } from 'pg';

/**
 * Test support only: not run as a test (the runner takes *.test.js) and not shipped (package.json leaves out
 * dist/**\/*.test.*).
 *
 * Drops a test file's database once its own connections have gone. A test file ends its pool, then drops the database
 * WITH (FORCE). pg-pool's end() resolves as soon as it has asked each connection to close, not when the connection has
 * closed (pg-pool 3.14: _pulseQueue calls _endCallback right after _remove starts client.end()). A server process that
 * has not yet read the close is then terminated by the forced drop, and it sends its client "terminating connection
 * due to administrator command". That client, idle and still holding the pool's listener, makes the pool emit
 * 'error'. A test's pool has no 'error' listener, so this is an uncaught exception. node --test fails the whole file
 * ("generated asynchronous activity after the test ended") although every test in it passed. Seen in PR #82's run of
 * 30 December 2026 (payments.chaos.test.js, seed 11). Reproduced locally: 91 of 800 connections were still open after
 * their pool's end() had resolved, in 200 rounds.
 *
 * So the drop waits, at most `waitMs`, until no other session is connected to the database, and only then forces it.
 * The connections are closing already, which normally takes milliseconds. A connection still there after the wait is
 * one the test never closed, and the forced drop ends it as before. Run on the admin connection, which is connected
 * to another database.
 */
export async function dropTestDatabase(admin: Client, dbName: string, waitMs = 5000): Promise<void> {
  // Written unquoted in the statements, as the test files create them: PostgreSQL folds the name to lower case.
  if (!/^[A-Za-z0-9_]{1,63}$/.test(dbName)) throw new Error(`not a test database name: ${dbName}`);
  const until = Date.now() + waitMs;
  for (;;) {
    const open = await admin.query('select 1 from pg_stat_activity where datname = $1 and pid <> pg_backend_pid() limit 1', [dbName.toLowerCase()]);
    if (!open.rowCount || Date.now() >= until) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  await admin.query(`drop database if exists ${dbName} with (force)`);
}
