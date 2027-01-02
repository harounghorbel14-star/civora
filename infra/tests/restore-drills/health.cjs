'use strict';
// pg-health: the bridge's own code on the restored data. Synthetic people only (P7-DEC1); the SIMULATED record source.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createPrivateKey, generateKeyPairSync, randomBytes, randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { service, Pool, url, withClient } = require('./lib.cjs');
const hb = service('health-bridge');
const { HealthBridge } = hb.dist('bridge.js');
const { Repository } = hb.dist('db/repository.js');
const { OwnTokens } = hb.dist('auth/own-tokens.js');
const { LocalKeys } = hb.dist('keys/key-service.js');
const { MemoryStore } = hb.dist('fhir/store.js');
const { HttpRecordSource } = hb.dist('source/record-source.js');
const { startSimulatedSource } = hb.dist('source/simulated-source.js');
const { HealthPolicyEngine } = hb.dep('@civora/policies');

const NOTE = 'Synthetic emergency: unconscious patient, allergies unknown.';
const TYPES = ['AllergyIntolerance'];
const ownerUrl = (c) => url(c.port, 'civora_health', 'civora_health', c.ownerPw);

function newKeys(s) {
  s.signing = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  s.field = randomBytes(32).toString('base64');
  s.people = { one: randomUUID(), two: randomUUID(), three: randomUUID(), doctor: randomUUID(), supervisor: randomUUID() };
  s.clinic = randomUUID();
  s.authority = randomUUID();
}

/** The bridge on the server at c.port, with this run's keys (or others, to show what their loss means). */
async function bridge(c, s, fn, field = s.field) {
  const secret = randomBytes(16).toString('hex');
  const src = await startSimulatedSource(0, secret, '127.0.0.1');
  const pool = new Pool({ connectionString: url(c.port, 'civora_health', 'civora_health_app', c.appPw), max: 4 });
  pool.on('error', () => undefined);
  try {
    const keys = new LocalKeys(createPrivateKey(s.signing), 'health-drill', Buffer.from(field, 'base64'));
    const tokens = new OwnTokens(keys, 'http://health.drill');
    const repo = new Repository(pool);
    const cfg = { env: 'test', selfIssuer: 'http://health.drill', supervisorTenant: s.authority, stepUpMaxAge: 300, emergencyMinutes: 30, identityConfirmSeconds: 0, tokenMinutes: 15, reviewHours: 72,
      syntheticLinks: true, eid: null };
    const b = new HealthBridge(cfg, repo, new HttpRecordSource(`http://127.0.0.1:${src.address().port}`, secret), new MemoryStore(), HealthPolicyEngine.load(), tokens, keys);
    return await fn(b, tokens, keys, repo);
  } finally {
    await pool.end();
    await new Promise((r) => src.close(r));
  }
}
const at = () => Math.floor(Date.now() / 1000);
const citizen = (sub) => ({ realm: 'citizens', issuer: 'http://kc.drill/citizens', subject: sub, tenantId: null, roles: [], practitionerId: null, authTime: at(), acr: '1', jkt: null, clientId: 'drill' });
const doctor = (s) => ({ ...citizen(s.people.doctor), realm: 'staff', issuer: 'http://kc.drill/staff', tenantId: s.clinic, roles: ['clinician'], practitionerId: 'PR-99000101' });
const supervisor = (s) => ({ ...doctor(s), subject: s.people.supervisor, tenantId: s.authority, roles: ['health-supervisor'], practitionerId: null });
const give = (b, sub) => b.grantConsent(citizen(sub), { practitionerId: 'PR-99000101', resourceTypes: TYPES, hours: 24 }, null, false);
const refusedWith = (code) => (e) => e.code === code || assert.fail(`expected ${code}, got ${e.code ?? e.message}`);

module.exports = {
  database: 'civora_health',
  async seed(c, s) {
    newKeys(s);
    await bridge(c, s, async (b) => {
      await b.linkSynthetic(citizen(s.people.one), { nationalId: '99000001' });
      await b.linkSynthetic(citizen(s.people.two), { nationalId: '99000002' });
      await b.linkSynthetic(citizen(s.people.three), { nationalId: '99000003' });
      s.withdrawn = await give(b, s.people.one);
      await b.checkpoint();
    });
  },
  /** After the backup, before the chosen moment: it must come back from the archived log. */
  async before(c, s) {
    await bridge(c, s, async (b, tokens) => {
      s.kept = await give(b, s.people.two);
      const t = await b.requestAccess(doctor(s), { patientCode: s.withdrawn.patientCode }, null);
      const claims = await tokens.verifyScoped(t.access_token);
      await b.fhirSearch(claims, 'AllergyIntolerance', new URLSearchParams({ patient: claims.patient }), null);
      const seen = await b.emergencyIdentityCheck(doctor(s), { nationalId: '99000004' }, null);
      await b.emergencyAccess(doctor(s), { identityCheckId: seen.identityCheckId, justification: NOTE }, null);
      await b.checkpoint();
    });
    // Medplum's database is on this server too: what stands in for its copy of the consent is written there.
    await withClient(url(c.port, 'medplum', 'medplum', c.otherPw), (q) => q.query("create table drill_consent_copy (id uuid primary key, status text not null)")
      .then(() => q.query("insert into drill_consent_copy values ($1, 'active')", [s.withdrawn.id])));
  },
  /** After the chosen moment: a patient withdraws a consent, and the authority removes a link made to the wrong record. */
  async after(c, s) {
    await bridge(c, s, async (b) => {
      await b.revokeConsent(citizen(s.people.one), s.withdrawn.id, null, false);
      await b.removeLink(supervisor(s), { patient: 'sim-99000003', reason: 'wrong-person', note: 'Synthetic: linked to the wrong record.' }, null);
      await b.checkpoint();
    });
    await withClient(url(c.port, 'medplum', 'medplum', c.otherPw), (q) => q.query("update drill_consent_copy set status = 'inactive'"));
  },

  async latest(c, s, check) {
    await check('the access log verifies, with its signed checkpoints, and the withdrawn consent stays withdrawn', () => bridge(c, s, async (b) => {
      const v = await b.verifyLog();
      assert.deepEqual([v.chain, v.checkpointsValid, v.checkpoints], [true, true, 3]);
      await assert.rejects(b.requestAccess(doctor(s), { patientCode: s.withdrawn.patientCode }, null), refusedWith('no-consent'));
      return `${v.entries} entries, ${v.checkpoints} checkpoints`;
    }));
  },

  async moment(c, s, check) {
    await check('the access log verifies, with its signed checkpoints', () => bridge(c, s, async (b) => {
      const v = await b.verifyLog();
      assert.deepEqual([v.chain, v.checkpointsValid, v.checkpoints], [true, true, 2]);
      return `${v.entries} entries`;
    }));
    await check('encrypted notes open with the health key, and not with another one: without the key service the backup does not give them back', async () => {
      await bridge(c, s, async (b) => assert.equal((await b.listEmergencies(supervisor(s), 'all')).emergencyAccesses[0].justification, NOTE));
      await bridge(c, s, (b) => assert.rejects(b.listEmergencies(supervisor(s), 'all')), randomBytes(32).toString('base64'));
    });
    await check('the danger is real: the withdrawn consent opens the record again, the removed link is back, and Medplum\'s copy on the same server says "active" too', async () => {
      await bridge(c, s, async (b) => {
        assert.ok((await b.requestAccess(doctor(s), { patientCode: s.withdrawn.patientCode }, null)).access_token);
        assert.equal((await b.me(citizen(s.people.three))).linked, true);
      });
      const copy = await withClient(url(c.port, 'medplum', 'medplum', c.otherPw), (q) => q.query('select status from drill_consent_copy'));
      assert.equal(copy.rows[0].status, 'active');
    });
    await check('runbook R-6: the after-restore step ends every open consent; a second run finds none', async () => {
      const run = () => execFileSync(process.execPath, [resolve(hb.root, 'dist/src/tools/after-restore.js'), '--restored-to', s.moment, '--incident', 'INC-DRILL-1'],
        { env: { ...process.env, CIVORA_ENV: 'test', HEALTH_DATABASE_OWNER_URL: ownerUrl(c) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      assert.equal(run(), 'ended 2 open consents of 2 patients');
      assert.equal(run(), 'ended 0 open consents of 0 patients');
    });
    await check('runbook R-6: the authority removes the wrong link again from its incident record', () => bridge(c, s, async (b) => {
      await b.removeLink(supervisor(s), { patient: 'sim-99000003', reason: 'wrong-person', note: 'Synthetic: removed again after the restore.' }, null);
      assert.equal((await b.me(citizen(s.people.three))).linked, false);
    }));
    await check('afterwards the clinician is refused, the patient sees why, the log still verifies, and the patient can give the consent again', () => bridge(c, s, async (b) => {
      await assert.rejects(b.requestAccess(doctor(s), { patientCode: s.withdrawn.patientCode }, null), refusedWith('no-consent'));
      assert.ok((await b.accessLog(citizen(s.people.one), false)).entries.some((e) => e.reason === 'restored-from-backup'));
      assert.ok((await b.patientNotices(citizen(s.people.one))).notices.some((n) => n.kind === 'consent-revoked' && n.refId === s.withdrawn.id));
      const again = await give(b, s.people.two);
      assert.ok((await b.requestAccess(doctor(s), { patientCode: again.patientCode }, null)).access_token);
      assert.equal(await b.checkpoint(), true);
      const v = await b.verifyLog();
      assert.deepEqual([v.chain, v.checkpointsValid], [true, true]);
    }));
  },
};
