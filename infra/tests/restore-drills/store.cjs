'use strict';
// The guide store (T2): conversations, opt-in histories, operator's stops, requests for a person. Synthetic people only.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { resolve } = require('node:path');
const { service, Pool, url } = require('./lib.cjs');
const guide = service('guide');
const { GuideStore } = guide.dist('store/guide-store.js');
const { AgentStops, ALL_TENANTS } = guide.dist('store/agent-stops.js');
const { Handoffs } = guide.dist('store/handoffs.js');
const appUrl = (c) => url(c.port, 'civora_guide_store', 'civora_guide_store_app', c.appPw);
const message = (question) => ({ question, redacted: {}, language: 'fr', outcome: 'refused', refusal: 'no-content', mode: null, answer: null, procedures: [], citations: [], confidence: 0, draft: true,
  corpusVersion: 1, modelSha256: null, template: null, templateDigest: null, gatewayRefusal: null, checkFailures: {} });

async function use(c, fn) {
  const pool = new Pool({ connectionString: appUrl(c), max: 2 });
  pool.on('error', () => undefined);
  try { return await fn({ store: new GuideStore(pool), stops: new AgentStops(pool), handoffs: new Handoffs(pool) }); } finally { await pool.end(); }
}

module.exports = {
  database: 'civora_guide_store',
  async seed(c, s) {
    s.person = randomUUID();
    s.tenant = randomUUID();
    await use(c, async ({ store }) => {
      await store.historyOn(s.person);
      s.mine = await store.createConversation(s.person);
      await store.addMessage(s.mine.id, message('Synthetic question kept in a history'));
    });
  },
  async before(c, s) {
    await use(c, async ({ store, handoffs }) => {
      s.anonymous = await store.createConversation();
      await store.addMessage(s.anonymous.id, message('Synthetic question of nobody'));
      await handoffs.request(s.anonymous.id, { uiLanguage: 'fr', note: null });
    });
  },
  /** After the chosen moment: the person turns the history off (it is deleted), and the operator stops the Guide. */
  async after(c, s) {
    await use(c, async ({ store, stops }) => {
      assert.equal((await store.historyOff(s.person)).conversations, 1);
      await stops.stop('guide', ALL_TENANTS, 'staff:drill', 'synthetic: wrong answers');
    });
  },
  async latest(c, s, check) {
    await check('the deleted history stays deleted, and the stopped agent stays stopped', () => use(c, async ({ store, stops }) => {
      assert.equal(await store.person(s.person), null);
      assert.equal(await stops.stopped('guide', s.tenant), true);
    }));
  },
  async moment(c, s, check) {
    await check('a conversation opens with its secret, and with no other', () => use(c, async ({ store }) => {
      assert.equal((await store.open(s.anonymous.id, s.anonymous.token)).messages, 1);
      await assert.rejects(store.open(s.anonymous.id, s.mine.token), /no such conversation/);
    }));
    await check('the danger is real: the history its person deleted is back, and the stopped agent runs', () => use(c, async ({ store, stops }) => {
      assert.equal((await store.history(s.person)).length, 1);
      assert.equal(await stops.stopped('guide', s.tenant), false);
    }));
    await check('the after-restore step deletes the histories and stops both agents; a second run changes nothing', async () => {
      const run = () => execFileSync(process.execPath, [resolve(guide.root, 'dist/src/tools/after-restore.js'), '--incident', 'INC-DRILL-1'],
        { env: { ...process.env, CIVORA_ENV: 'test', GUIDE_STORE_DATABASE_URL: appUrl(c) }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      assert.equal(run(), 'stopped 2 agents; deleted 1 histories with 1 conversations; 1 requests for a person are open');
      assert.equal(run(), 'stopped 0 agents; deleted 0 histories with 0 conversations; 1 requests for a person are open');
      await use(c, async ({ store, stops }) => {
        assert.equal(await store.person(s.person), null);
        assert.equal(await stops.stopped('guide', s.tenant), true);
        assert.equal((await store.open(s.anonymous.id, s.anonymous.token)).messages, 1);
      });
    });
  },
};
