import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { loadAppConfig } from './app-config';
import { civoraEnvironment, ENVIRONMENTS } from './environment';

describe('loadAppConfig', () => {
  it('prefers DATABASE_URL_FILE (secret volume) over DATABASE_URL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'civora-cfg-'));
    const file = join(dir, 'database-url');
    writeFileSync(file, 'postgres://from-file@db/x\n');
    const cfg = loadAppConfig({ CIVORA_ENV: 'dev', DATABASE_URL_FILE: file, DATABASE_URL: 'postgres://from-env@db/x' });
    assert.equal(cfg.databaseUrl, 'postgres://from-file@db/x');
  });
  it('rejects an unknown environment and an invalid port', () => {
    assert.throws(() => loadAppConfig({ CIVORA_ENV: 'production' }), /CIVORA_ENV: production is not one of dev, test, staging, pilot, prod/);
    assert.throws(() => loadAppConfig({ CIVORA_ENV: 'Dev' }), /not one of/);
    assert.throws(() => loadAppConfig({ CIVORA_ENV: 'dev', PORT: '70000' }), /invalid PORT/);
  });
  it('requires CIVORA_ENV: no default (Railway ran the core with no variables, as dev; P9-RW2)', () => {
    assert.throws(() => loadAppConfig({}), /CIVORA_ENV is not set .*there is no default/);
    assert.throws(() => loadAppConfig({ CIVORA_ENV: '' }), /CIVORA_ENV is not set/);
    assert.deepEqual([...ENVIRONMENTS], ['dev', 'test', 'staging', 'pilot', 'prod']);
    for (const e of ENVIRONMENTS) assert.equal(civoraEnvironment({ CIVORA_ENV: e }), e);
  });
  it('the service started with no variables exits 1 naming CIVORA_ENV, before any module is created', () => {
    const r = spawnSync(process.execPath, [join(__dirname, '..', 'main.js')], { env: { PATH: process.env.PATH ?? '' }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /"level":"fatal","service":"civora-core","msg":"CIVORA_ENV is not set/);
    const p = spawnSync(process.execPath, [join(__dirname, '..', 'main.js')], { env: { PATH: process.env.PATH ?? '', CIVORA_ENV: 'production' }, encoding: 'utf8', timeout: 30_000 });
    assert.equal(p.status, 1);
    assert.match(p.stderr, /CIVORA_ENV: production is not one of/);
  });
  it('defaults to the TN pack with no database', () => {
    const cfg = loadAppConfig({ CIVORA_ENV: 'dev' });
    assert.deepEqual([cfg.countryPack, cfg.environment, cfg.databaseUrl, cfg.countryPacksDir], ['tn', 'dev', null, null]);
  });
  it('reads packs from another directory in dev and test only (the image\'s own packs elsewhere)', () => {
    assert.equal(loadAppConfig({ CIVORA_ENV: 'test', COUNTRY_PACKS_DIR: '/tmp/packs' }).countryPacksDir, '/tmp/packs');
    assert.equal(loadAppConfig({ CIVORA_ENV: 'dev', COUNTRY_PACKS_DIR: ' ' }).countryPacksDir, null);
    for (const env of ['staging', 'pilot', 'prod']) {
      assert.throws(() => loadAppConfig({ CIVORA_ENV: env, COUNTRY_PACKS_DIR: '/tmp/packs' }), /dev and test only/);
    }
  });
});
