import { strict as assert } from 'node:assert';
import type { AddressInfo } from 'node:net';
import { describe, it } from 'node:test';
import { fakeCore, ORIGIN, sign } from './fixture.test.helper';
import { DirectoryServer } from './server';

/** Serving the directory (P5-D3, P5-A2; doc phase-5/06): the verified site, rebuilt on publication, never a refused build. */
describe('directory server', () => {
  it('serves the verified site with the production headers; one address per page; 404; health and metrics', async () => {
    const core = await fakeCore();
    const logs: Record<string, unknown>[] = [];
    const d = new DirectoryServer({ get: core.get, origin: ORIGIN, log: (e) => logs.push(e) });
    const server = await d.start(0, '127.0.0.1');
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const page = await fetch(`${base}/fr/services/birth-extract/`);
      assert.equal(page.status, 200);
      assert.match(page.headers.get('content-security-policy')!, /script-src 'none'/);
      assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8');
      assert.match(await page.text(), /Extrait de naissance/);
      const again = await fetch(`${base}/fr/services/birth-extract/`, { headers: { 'if-none-match': page.headers.get('etag')! } });
      assert.equal(again.status, 304);
      const noSlash = await fetch(`${base}/fr/services/birth-extract`, { redirect: 'manual' });
      assert.equal(noSlash.status, 301);
      assert.equal(noSlash.headers.get('location'), '/fr/services/birth-extract/');
      assert.equal((await fetch(`${base}/assets/directory.css`)).headers.get('content-type'), 'text/css; charset=utf-8');
      for (const bad of ['/nope/', '/fr/services/../../etc/passwd', '/.git/config', '/%2e%2e/x']) assert.equal((await fetch(`${base}${bad}`)).status, 404, bad);
      assert.equal((await fetch(`${base}/fr/services/`, { method: 'POST' })).status, 405);
      assert.equal((await fetch(`${base}/healthz`)).status, 200);
      const m = await (await fetch(`${base}/metrics`)).text();
      assert.match(m, /^civora_directory_site_loaded 1$/m);
      assert.match(m, /^civora_directory_services 2$/m);
      assert.match(m, /^civora_directory_build_failures_total 0$/m);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('a publication is rebuilt; a build that fails its checks keeps the previous site, counted and logged; nothing served before the first build', async () => {
    const core = await fakeCore();
    const logs: Record<string, unknown>[] = [];
    const d = new DirectoryServer({ get: core.get, origin: ORIGIN, log: (e) => logs.push(e) });
    const req = async (path: string) => {
      let status = 0; let body = '';
      const res = { writeHead: (s: number) => { status = s; return res; }, end: (b?: string) => { body = b ?? ''; } };
      d.handle({ method: 'GET', url: path, headers: {} } as never, res as never);
      return { status, body };
    };
    assert.equal((await req('/fr/services/')).status, 503, 'no site before the first verified build');
    assert.equal((await req('/healthz')).status, 503);
    await d.refresh();
    assert.equal((await req('/fr/services/')).status, 200);
    // Unchanged published set: no rebuild.
    const builds = () => logs.filter((l) => l.msg === 'directory built').length;
    await d.refresh();
    assert.equal(builds(), 1);
    // A new version is published (the versions list changes): rebuilt with the new fee.
    const v3 = JSON.parse((core.routes.get('/v1/services/TN-CIV-001/versions/2/content') as { content: string }).content);
    v3.version = 3; v3.requirements = v3.requirements.map((r: { kind: string }) => (r.kind === 'fee' ? { ...r, amount_tnd: 4 } : r));
    const c3 = JSON.stringify(v3);
    core.routes.set('/v1/services/TN-CIV-001/versions/3/content', { content: c3, signature: await sign(c3) });
    core.routes.set('/v1/services/TN-CIV-001/versions/3', core.routes.get('/v1/services/TN-CIV-001/versions/2'));
    core.routes.set('/v1/services/TN-CIV-001/versions', [{ version: 3, state: 'published' }, { version: 2, state: 'superseded' }, { version: 1, state: 'superseded' }]);
    await d.refresh();
    assert.equal(builds(), 2);
    assert.match((await req('/fr/services/birth-extract/')).body, /4[,.]000|4 TND|4,0/);
    // A version whose content was altered after signing is published: the build is refused, the last good site stays.
    const bad = { ...(core.routes.get('/v1/services/TN-CIV-001/versions/3/content') as { content: string; signature: string }) };
    const tampered = bad.content.replace('"amount_tnd":4', '"amount_tnd":40');
    assert.notEqual(tampered, bad.content);
    core.routes.set('/v1/services/TN-CIV-001/versions/3/content', { ...bad, content: tampered });
    await d.refresh(true); // the published set did not change, so only a forced rebuild (or the next publication) reads it
    const page = await req('/fr/services/birth-extract/');
    assert.equal(page.status, 200, 'still served');
    assert.ok(!/40[,.]000/.test(page.body), 'the altered fee never reaches the page');
    assert.match(d.metrics(), /^civora_directory_build_failures_total 1$/m);
    assert.ok(logs.some((l) => l.level === 'error' && /previous site is still served/.test(String(l.msg))));
  });

  it('the daily link check runs here and its gauges are on /metrics (P5-T2)', async () => {
    const core = await fakeCore();
    const d = new DirectoryServer({ get: core.get, origin: ORIGIN, log: () => undefined,
      linkFetch: async (url) => ({ status: url.includes('decret') ? 404 : 200, headers: { get: () => null } }) });
    await d.refresh();
    await d.checkLinksNow();
    const m = d.metrics();
    assert.match(m, /^civora_directory_links_broken 1$/m);
    assert.match(m, /^civora_directory_links_checked \d+$/m);
  });
});
