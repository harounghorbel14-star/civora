import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { Client } from 'pg';
import { resilientPool } from './pg-pool';

/**
 * The failure the HA rehearsals found (week 6): an idle pooled connection killed by the server (a leader crash, a
 * restart) ended the whole core process. Runs only when TEST_DATABASE_URL is set (CI; local Postgres).
 */
const url = process.env.TEST_DATABASE_URL;

describe('resilientPool', { skip: !url && 'TEST_DATABASE_URL not set' }, () => {
  it('survives the server ending an idle connection, and the next query reconnects', async () => {
    const name = `civora-pool-test-${process.pid}`;
    const pool = resilientPool({ connectionString: url, max: 1, application_name: name, idleTimeoutMillis: 30_000 }, 'test');
    // No listener of the test's own: without the pool's, the 'error' event below would end this test process.
    assert.equal(pool.listenerCount('error'), 1);
    const admin = new Client({ connectionString: url });
    await admin.connect();
    try {
      const before = (await pool.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
      // The connection is now idle in the pool; the server ends it, as a crashed or restarted leader does.
      const killed = await admin.query('select pg_terminate_backend(pid) as ok from pg_stat_activity where application_name = $1', [name]);
      assert.equal(killed.rows.length, 1);
      for (let i = 0; i < 100 && pool.totalCount > 0; i++) await new Promise((r) => setTimeout(r, 20));
      assert.equal(pool.totalCount, 0, 'the pool dropped the lost connection (and the process is still here)');
      const after = (await pool.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid;
      assert.notEqual(after, before, 'a new connection');
    } finally {
      await admin.end();
      await pool.end();
    }
  });
});
