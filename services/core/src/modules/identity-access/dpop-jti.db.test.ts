import { strict as assert } from 'node:assert';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { Client, Pool } from 'pg';
import { dropTestDatabase } from '../../common/drop-database.test.helper';

const adminUrl = process.env.TEST_DATABASE_URL;
const root = resolve(__dirname, '..', '..', '..', '..');

/**
 * The DPoP replay store (migrations iam-dpop-jti and iam-dpop-jti-sweep-skip-locked; doc phase-3/14). A proof's
 * identifier is fresh once inside its window. A claim never waits for expired rows that another claim is sweeping:
 * before the second migration, claims could lock those rows in different orders and deadlock, and the request was
 * answered 503. The function runs as its owner (SECURITY DEFINER), so these tests call it as the owner; the grant to
 * the application role is tested end to end (identity.e2e.test.ts).
 */
describe('DPoP replay store: iam.claim_dpop_jti', { skip: !adminUrl && 'TEST_DATABASE_URL not set' }, () => {
  let dbName = '';
  let dbUrl = '';
  let owner: Client;

  before(async () => {
    dbName = `dpop_jti_${Date.now()}_${process.pid}`;
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await admin.query(`create database ${dbName}`);
      // The migrations grant to the application role, which exists once for the whole server. It is only created
      // here, never altered: two ALTER ROLE statements on one role at the same time fail one of them.
      try { await admin.query('create role civora_core_app login nobypassrls'); } catch { /* exists */ }
    } finally {
      await admin.end();
    }
    const u = new URL(adminUrl as string);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    execFileSync(resolve(root, 'node_modules', '.bin', 'node-pg-migrate'),
      ['up', '--migrations-dir', 'migrations', '--migration-file-language', 'sql', '--migrations-table', 'schema_migrations', '--check-order'],
      { cwd: root, env: { ...process.env, DATABASE_URL: dbUrl }, stdio: 'pipe' });
    owner = new Client({ connectionString: dbUrl });
    await owner.connect();
  });

  after(async () => {
    await owner?.end();
    const admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    try {
      await dropTestDatabase(admin, dbName);
    } finally {
      await admin.end();
    }
  });

  const claim = async (c: Client | Pool, digest: Buffer, ttlSeconds = 120): Promise<boolean> =>
    (await c.query<{ fresh: boolean }>('select iam.claim_dpop_jti($1, $2) as fresh', [digest, ttlSeconds])).rows[0]!.fresh;
  const expiredRows = async (): Promise<number> =>
    Number((await owner.query<{ n: string }>('select count(*) as n from iam.dpop_jti where expires_at < now()')).rows[0]!.n);

  it('an identifier is fresh once inside its window, and fresh again once the window has passed; bad input is refused', async () => {
    const d = randomBytes(32);
    assert.equal(await claim(owner, d), true);
    assert.equal(await claim(owner, d), false);
    // Its window has passed (the row may not be swept yet): fresh again.
    await owner.query("update iam.dpop_jti set expires_at = now() - interval '1 second' where digest = $1", [d]);
    assert.equal(await claim(owner, d), true);
    assert.equal(await claim(owner, d), false);
    for (const ttl of [0, 601]) {
      await assert.rejects(claim(owner, randomBytes(32), ttl), (e: { code?: string }) => e.code === '22023', `lifetime ${ttl}`);
    }
    await assert.rejects(claim(owner, randomBytes(16)), (e: { code?: string }) => e.code === '23514', 'a digest of 16 bytes');
  });

  it('a claim does not wait for expired rows another claim holds: it skips them, and a later claim sweeps them', async () => {
    await owner.query(`insert into iam.dpop_jti (digest, expires_at)
      select decode(md5(g::text || random()::text) || md5(random()::text), 'hex'), now() - make_interval(secs => g) from generate_series(1, 30) g`);
    const holder = new Client({ connectionString: dbUrl });
    const other = new Client({ connectionString: dbUrl });
    await holder.connect();
    await other.connect();
    try {
      // Another claim is sweeping these rows: its transaction has locked them and has not finished.
      await holder.query('begin');
      const held = (await holder.query('select digest from iam.dpop_jti where expires_at < now() for update')).rowCount ?? 0;
      assert.ok(held >= 30, `${held} rows held`);
      // Before the fix the claim waited for the holder here (and was cancelled by this timeout: 57014).
      await other.query("set statement_timeout = '5s'");
      const started = Date.now();
      assert.equal(await claim(other, randomBytes(32)), true);
      const waited = Date.now() - started;
      assert.ok(waited < 2000, `the claim waited ${waited} ms for rows another claim holds`);
      assert.equal(await expiredRows(), held, 'the rows it could not lock are left as they were');
      await holder.query('rollback');
      // Released: the next claim sweeps them (at most 200 a claim).
      assert.equal(await claim(other, randomBytes(32)), true);
      assert.equal(await expiredRows(), 0);
    } finally {
      await holder.query('rollback').catch(() => undefined);
      await holder.end();
      await other.end();
    }
  });

  it('many clients at once, with rows expiring while they claim: no claim fails (no deadlock), and every replay is refused', async () => {
    const clients = 12;
    const pool = new Pool({ connectionString: dbUrl, max: clients });
    const failures = new Map<string, number>();
    let claimed = 0;
    let replaysChecked = 0;
    let wrong = 0;
    const until = Date.now() + 3000;
    try {
      await Promise.all(Array.from({ length: clients }, async () => {
        while (Date.now() < until) {
          const d = randomBytes(32);
          try {
            // A one-second window, so that rows expire and are swept while the other clients claim.
            const started = Date.now();
            if (!(await claim(pool, d, 1))) wrong += 1;
            const replay = await claim(pool, d, 1);
            // Inside the window for certain (both claims began less than a second apart): the replay is refused.
            if (Date.now() - started < 1000) {
              replaysChecked += 1;
              if (replay) wrong += 1;
            }
            claimed += 1;
          } catch (e) {
            const code = (e as { code?: string }).code ?? 'error';
            failures.set(code, (failures.get(code) ?? 0) + 1);
          }
        }
      }));
    } finally {
      await pool.end();
    }
    assert.deepEqual(Object.fromEntries(failures), {}, 'claims failed (40P01: deadlock)');
    assert.equal(wrong, 0, 'a new identifier not fresh, or a replay inside its window accepted');
    assert.ok(claimed > 200 && replaysChecked > 200, `only ${claimed} identifiers claimed, ${replaysChecked} replays checked`);
  });
});
