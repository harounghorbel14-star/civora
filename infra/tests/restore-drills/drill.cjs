'use strict';
// One step of the drill for one database: node drill.cjs <core|health|public|store> <step>, with DRILL_PORT, DRILL_STATE,
// DRILL_OWNER_PW, DRILL_APP_PW and DRILL_OTHER_PW (called by run.sh).
const assert = require('node:assert/strict');
const { checker, differences, fingerprint, load, save, url, withClient } = require('./lib.cjs');
const [, , name, step] = process.argv;
const db = require(`./${name}.cjs`);
const env = process.env;
const c = { port: env.DRILL_PORT, ownerPw: env.DRILL_OWNER_PW, appPw: env.DRILL_APP_PW, otherPw: env.DRILL_OTHER_PW };
const print = () => withClient(url(c.port, db.database, db.database, c.ownerPw), fingerprint);

async function main() {
  const s = step === 'seed' ? {} : load(env.DRILL_STATE);
  if (step === 'seed') await db.seed(c, s);
  else if (step === 'before') {
    await db.before(c, s);
    s.atMoment = await print();
    await new Promise((r) => setTimeout(r, 300));
    s.moment = await withClient(url(c.port, db.database, db.database, c.ownerPw), async (q) => (await q.query("select to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') as t")).rows[0].t);
    await new Promise((r) => setTimeout(r, 300));
    process.stdout.write(s.moment);
  } else if (step === 'after') {
    await db.after(c, s);
    s.atEnd = await print();
    assert.ok(differences(s.atMoment, s.atEnd).length > 0, 'the two moments must differ, or the drill proves nothing');
  } else if (step === 'moment' || step === 'latest') {
    const { check, done } = checker(step === 'moment' ? `${name}, chosen moment` : `${name}, latest`);
    await check(`${db.database}: every row, role, right, rule and function is as it was`, async () => {
      const wanted = step === 'moment' ? s.atMoment : s.atEnd;
      const now = await print();
      assert.deepEqual(differences(wanted, now), []);
      assert.ok(differences(step === 'moment' ? s.atEnd : s.atMoment, now).length > 0, 'the comparison must tell the two moments apart');
      const rows = Object.entries(now).filter(([k]) => k.startsWith('table ')).reduce((n, [, v]) => n + Number(v.split(':')[0]), 0);
      return `${Object.keys(now).filter((k) => k.startsWith('table ')).length} tables, ${rows} rows`;
    });
    await db[step](c, s, check);
    done();
    return;
  } else if (step === 'differs') {
    const d = differences(s.atEnd, await print());
    process.stdout.write(d.length ? `different: ${d.length} of its parts` : 'same');
    process.exitCode = d.length ? 0 : 1;
    return;
  } else throw new Error(`unknown step ${step}`);
  save(env.DRILL_STATE, s);
}
main().catch((e) => { process.stderr.write(`drill ${name} ${step}: ${e.stack}\n`); process.exit(1); });
