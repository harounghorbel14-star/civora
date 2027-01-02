import { strict as assert } from 'node:assert';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { EnvelopeCipher, EnvelopeError, loadEnvelopeCipher } from './envelope';
import { ClamdScanner, EICAR, EicarTestOnlyScanner, loadMalwareScanner, ScannerUnavailable } from './malware-scanner';
import { FilesystemObjectStore, loadObjectStore, ObjectStoreError, S3ObjectStore, signV4 } from './object-store';

/**
 * Object storage, envelope encryption and malware scanning (Phase 6 week 3; ADR-020, P6-SEC4). The S3 and clamd tests
 * run against real services when their addresses are set, and must run when CIVORA_S3_TESTS / CIVORA_CLAMD_TESTS is
 * "required" (CI starts SeaweedFS and ClamAV for them).
 */
const S3 = process.env.S3_TEST_ENDPOINT;
const CLAMD = process.env.CLAMD_TEST_HOST;
if (process.env.CIVORA_S3_TESTS === 'required' && !S3) throw new Error('CIVORA_S3_TESTS=required but S3_TEST_ENDPOINT is not set');
if (process.env.CIVORA_CLAMD_TESTS === 'required' && !CLAMD) throw new Error('CIVORA_CLAMD_TESTS=required but CLAMD_TEST_HOST is not set');

const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n%synthetic test document\n', 'ascii'), randomBytes(256), Buffer.from('\n%%EOF\n', 'ascii')]);

describe('object storage (ADR-020)', () => {
  it('SigV4 reproduces the documented AWS example (GET object with a Range header)', () => {
    // From the Amazon S3 API reference, "Signature calculations for the Authorization header", example GET object.
    const a = signV4({ method: 'GET', url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'), headers: { range: 'bytes=0-9' },
      payloadHash: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', region: 'us-east-1', service: 's3',
      accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY', amzDate: '20130524T000000Z' });
    assert.match(a, /SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41$/);
  });

  it('filesystem store (dev and test): put, get, delete; keys cannot escape the directory', async () => {
    const s = new FilesystemObjectStore(mkdtempSync(join(tmpdir(), 'objects-')));
    await s.put('cases/t1/c1/d1', PDF, 'application/pdf');
    assert.deepEqual(await s.get('cases/t1/c1/d1'), PDF);
    await s.delete('cases/t1/c1/d1');
    assert.equal(await s.get('cases/t1/c1/d1'), null);
    for (const bad of ['../x/y', 'cases/../../etc/passwd', '/abs/path', 'cases', 'Cases/A/b', 'cases/t1/c1/d1/']) {
      await assert.rejects(s.put(bad, PDF, 'application/pdf'), ObjectStoreError, bad);
    }
  });

  it('configuration: filesystem in dev and test only; S3 needs its settings and TLS outside dev and test', () => {
    assert.equal(loadObjectStore({}), null);
    assert.throws(() => loadObjectStore({ OBJECT_STORE: 'filesystem', OBJECT_STORE_DIR: '/tmp/x', CIVORA_ENV: 'production' }), /dev and test only/);
    assert.throws(() => loadObjectStore({ OBJECT_STORE: 's3', S3_ENDPOINT: 'https://s3.example.test' }), /S3_BUCKET/);
    assert.throws(() => loadObjectStore({ OBJECT_STORE: 's3', S3_ENDPOINT: 'http://s3.example.test', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's', CIVORA_ENV: 'staging' }), /TLS/);
    assert.equal(loadObjectStore({ OBJECT_STORE: 's3', S3_ENDPOINT: 'https://s3.example.test', S3_BUCKET: 'b', S3_ACCESS_KEY_ID: 'a', S3_SECRET_ACCESS_KEY: 's', CIVORA_ENV: 'staging' })!.kind, 's3');
    assert.throws(() => loadObjectStore({ OBJECT_STORE: 'ftp' }), /filesystem or s3/);
  });

  it('S11-21: a store that hangs is given up in time: reading after 10 s and deleting after 5 s, within the web app\'s limits', async () => {
    const asked: string[] = [];
    const hangs = createServer((req) => { asked.push(req.method ?? ''); });
    await new Promise<void>((r) => hangs.listen(0, '127.0.0.1', r));
    const s = new S3ObjectStore({ endpoint: `http://127.0.0.1:${(hangs.address() as AddressInfo).port}`, region: 'us-east-1', bucket: 'b', accessKeyId: 'a', secretAccessKey: 's' });
    const key = `cases/${randomUUID()}/${randomUUID()}/${randomUUID()}`;
    const late = async (what: Promise<unknown>): Promise<number> => { const at = Date.now(); await assert.rejects(what, { name: 'TimeoutError' }); return Date.now() - at; };
    try {
      const [get, del] = await Promise.all([late(s.get(key)), late(s.delete(key))]);
      assert.ok(get >= 9_900 && get < 14_000 && del >= 4_900 && del < 9_000, `${get} ${del}`);
      assert.deepEqual(asked.sort(), ['DELETE', 'GET']);
    } finally {
      hangs.closeAllConnections();
      await new Promise((r) => hangs.close(r));
    }
  });

  it('S3-compatible store (SeaweedFS): signed put, get, delete; a wrong secret is refused', { skip: !S3 && 'S3_TEST_ENDPOINT not set' }, async () => {
    const cfg = { endpoint: S3!, region: 'us-east-1', bucket: `civora-test-${Date.now()}`, accessKeyId: process.env.S3_TEST_ACCESS_KEY_ID!, secretAccessKey: process.env.S3_TEST_SECRET_ACCESS_KEY! };
    const s = new S3ObjectStore(cfg);
    await s.ensureBucket();
    await s.ensureBucket();
    const key = `cases/${randomUUID()}/${randomUUID()}/${randomUUID()}`;
    await s.put(key, PDF, 'application/pdf');
    assert.deepEqual(await s.get(key), PDF);
    assert.equal(await s.get(`${key}-missing`), null);
    await s.delete(key);
    assert.equal(await s.get(key), null);
    const wrong = new S3ObjectStore({ ...cfg, secretAccessKey: `${cfg.secretAccessKey}-wrong` });
    await assert.rejects(wrong.put(key, PDF, 'application/pdf'), /HTTP 403/);
    await assert.rejects(wrong.get(key), /HTTP 403/);
  });
});

describe('envelope encryption (ADR-020)', () => {
  const k1 = randomBytes(32);
  const k2 = randomBytes(32);
  it('round trip; each object under its own data key; bound to its object key; tampering detected', () => {
    const c = new EnvelopeCipher(new Map([['k1', k1]]), 'k1');
    const a = c.seal('cases/t/c/d1', PDF);
    const b = c.seal('cases/t/c/d1', PDF);
    assert.notDeepEqual(a, b, 'random data key and IVs');
    assert.ok(!a.includes(PDF.subarray(0, 32)), 'no plaintext in the stored bytes');
    assert.deepEqual(c.open('cases/t/c/d1', a), PDF);
    assert.throws(() => c.open('cases/t/c/d2', a), EnvelopeError, 'stored under another key');
    const t = Buffer.from(a);
    t[t.length - 1] ^= 1;
    assert.throws(() => c.open('cases/t/c/d1', t), EnvelopeError);
    assert.throws(() => c.open('cases/t/c/d1', a.subarray(0, 40)), EnvelopeError);
    assert.throws(() => c.open('cases/t/c/d1', PDF), /not a sealed object/);
  });

  it('rotation: a new active KEK seals; older KEKs still open; an unknown KEK does not', () => {
    const old = new EnvelopeCipher(new Map([['k1', k1]]), 'k1').seal('cases/t/c/d', PDF);
    const rotated = new EnvelopeCipher(new Map([['k1', k1], ['k2', k2]]), 'k2');
    assert.deepEqual(rotated.open('cases/t/c/d', old), PDF);
    assert.equal(rotated.seal('cases/t/c/d', PDF).subarray(5, 7).toString('ascii'), 'k2');
    assert.throws(() => new EnvelopeCipher(new Map([['k2', k2]]), 'k2').open('cases/t/c/d', old), /no KEK k1/);
    assert.throws(() => new EnvelopeCipher(new Map([['k1', randomBytes(16)]]), 'k1'), /32 bytes/);
  });

  it('configuration: keys from OBJECT_KEKS; a random key in dev and test only; none elsewhere', () => {
    const c = loadEnvelopeCipher({ OBJECT_KEKS: `a:${k1.toString('base64')},b:${k2.toString('base64')}`, OBJECT_KEK_ACTIVE: 'b' });
    assert.equal(c!.activeKeyId, 'b');
    assert.equal(loadEnvelopeCipher({ CIVORA_ENV: 'test' })!.activeKeyId, 'ephemeral');
    assert.equal(loadEnvelopeCipher({ CIVORA_ENV: 'production' }), null);
  });
});

describe('malware scanning (P6-SEC4)', () => {
  it('the test stand-in loads in test only and is labelled as not a scanner', async () => {
    assert.throws(() => loadMalwareScanner({ MALWARE_SCANNER: 'eicar-test-only', CIVORA_ENV: 'dev' }), /not a scanner/);
    assert.equal(loadMalwareScanner({}), null);
    assert.throws(() => loadMalwareScanner({ MALWARE_SCANNER: 'clamd' }), /CLAMD_HOST/);
    const s = loadMalwareScanner({ MALWARE_SCANNER: 'eicar-test-only', CIVORA_ENV: 'test' })!;
    assert.equal((await s.scan(EICAR)).verdict, 'infected');
    assert.equal((await new EicarTestOnlyScanner().scan(PDF)).verdict, 'clean');
  });

  it('a scanner that does not answer fails closed', async () => {
    await assert.rejects(new ClamdScanner('127.0.0.1', 9, 2000).scan(PDF), ScannerUnavailable);
  });

  it('ClamAV (clamd INSTREAM): EICAR is found, a clean PDF passes, the signature version is recorded', { skip: !CLAMD && 'CLAMD_TEST_HOST not set' }, async () => {
    const s = new ClamdScanner(CLAMD!, Number(process.env.CLAMD_TEST_PORT ?? 3310));
    const bad = await s.scan(EICAR);
    assert.equal(bad.verdict, 'infected');
    assert.match(bad.signature!, /Eicar/i);
    assert.match(bad.engine, /^ClamAV \d+\.\d+\.\d+\/\d+\//);
    const good = await s.scan(PDF);
    assert.deepEqual([good.verdict, good.signature], ['clean', null]);
    const big = Buffer.concat([PDF, randomBytes(3 * 1024 * 1024)]);
    assert.equal((await s.scan(big)).verdict, 'clean', 'streamed in chunks');
  });
});
