import { strict as assert } from 'node:assert';
import { describe, it } from 'node:test';
import { checkLink, checkLinks, type LinkFetch, linkMetrics, linksOf } from './links';
import type { Snapshot } from './content';

/** A web of pages for the checker: url → status (and location), a hang, or a network failure. */
function web(pages: Record<string, number | [number, string] | 'hang' | 'fail'>): { fetch: LinkFetch; asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    fetch: async (url, init) => {
      asked.push(url);
      assert.equal(init.redirect, 'manual');
      assert.match(init.headers['user-agent']!, /^civora-directory-link-check\//);
      const p = pages[url];
      if (p === undefined || p === 'fail') throw Object.assign(new TypeError('fetch failed'), { name: 'TypeError' });
      if (p === 'hang') {
        // A server that never answers; the keep-alive timer stands for the open socket (AbortSignal.timeout's is unref'd).
        const keep = setTimeout(() => undefined, 5000);
        return new Promise((_, reject) => init.signal.addEventListener('abort', () => { clearTimeout(keep); reject(Object.assign(new Error('timeout'), { name: 'TimeoutError' })); }));
      }
      const [status, location] = Array.isArray(p) ? p : [p, null];
      return { status, headers: { get: (n: string) => (n === 'location' ? location : null) } };
    },
  };
}

describe('link checking of the official sources (P5-T2)', () => {
  it('2xx is reachable; a redirect is followed and reported with where it ends; 4xx/5xx is broken', async () => {
    const w = web({
      'https://a.gov.tn/ok': 200,
      'https://a.gov.tn/old': [301, '/new'], 'https://a.gov.tn/new': [302, 'https://b.gov.tn/final'], 'https://b.gov.tn/final': 200,
      'https://a.gov.tn/gone': 404, 'https://a.gov.tn/down': 503,
    });
    assert.deepEqual(await checkLink('https://a.gov.tn/ok', w.fetch), { url: 'https://a.gov.tn/ok', status: 'ok', code: 200 });
    assert.deepEqual(await checkLink('https://a.gov.tn/old', w.fetch), { url: 'https://a.gov.tn/old', status: 'redirected', code: 200, finalUrl: 'https://b.gov.tn/final' });
    assert.deepEqual(await checkLink('https://a.gov.tn/gone', w.fetch), { url: 'https://a.gov.tn/gone', status: 'broken', code: 404, reason: 'http-error' });
    assert.equal((await checkLink('https://a.gov.tn/down', w.fetch)).reason, 'http-error');
  });

  it('broken: not https, a redirect to http, a loop, too many redirects, a timeout, a network error', async () => {
    const hops = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`https://h.tn/${i}`, [301, `https://h.tn/${i + 1}`] as [number, string]]));
    const w = web({ 'https://a.tn/to-http': [301, 'http://a.tn/plain'], 'https://a.tn/loop1': [302, 'https://a.tn/loop2'], 'https://a.tn/loop2': [302, 'https://a.tn/loop1'],
      'https://a.tn/slow': 'hang', 'https://a.tn/fail': 'fail', ...hops });
    assert.equal((await checkLink('http://a.tn/plain', w.fetch)).reason, 'not-https');
    assert.deepEqual(w.asked, [], 'nothing is fetched over http: the link is refused before any request');
    assert.deepEqual(await checkLink('https://a.tn/to-http', w.fetch), { url: 'https://a.tn/to-http', status: 'broken', code: 0, reason: 'not-https', finalUrl: 'http://a.tn/plain' });
    assert.equal((await checkLink('https://a.tn/loop1', w.fetch)).reason, 'redirect-loop');
    assert.equal((await checkLink('https://h.tn/0', w.fetch)).reason, 'too-many-redirects');
    assert.equal((await checkLink('https://a.tn/slow', w.fetch, { timeoutMs: 50 })).reason, 'timeout');
    assert.equal((await checkLink('https://a.tn/fail', w.fetch)).reason, 'network');
    assert.ok(w.asked.length > 0 && w.asked.every((u) => new URL(u).protocol === 'https:'), 'across every case, only https was ever requested (the redirect to http was not followed)');
  });

  it('every cited link of the published directory, once, with where it is cited; checked a few at a time; gauges', async () => {
    const version = (code: string, v: number, state: 'published' | 'superseded', urls: string[], online: string | null) =>
      ({ content: { code, version: v, online_url: online }, state, sources: urls.map((url, i) => ({ id: `${code}-${i}`, url })) });
    const snap = {
      services: [
        { versions: [version('TN-CIV-001', 2, 'published', ['https://a.gov.tn/ok', 'https://a.gov.tn/gone'], 'https://e.gov.tn/start'), version('TN-CIV-001', 1, 'superseded', ['https://old.gov.tn/x'], null)] },
        { versions: [version('TN-CIV-002', 1, 'published', ['https://a.gov.tn/ok'], null)] },
      ],
      offices: [{ code: 'TUN-01', source: { url: 'https://a.gov.tn/offices' } }],
    } as unknown as Snapshot;
    const links = linksOf(snap);
    assert.deepEqual(Object.fromEntries(links), {
      'https://a.gov.tn/ok': ['TN-CIV-001 v2', 'TN-CIV-002 v1'], 'https://a.gov.tn/gone': ['TN-CIV-001 v2'], 'https://e.gov.tn/start': ['TN-CIV-001 online'],
      'https://a.gov.tn/offices': ['office TUN-01'],
    }, 'superseded versions are history: their sources are not checked');
    let open = 0, peak = 0;
    const w = web({ 'https://a.gov.tn/ok': 200, 'https://a.gov.tn/gone': 404, 'https://e.gov.tn/start': 200, 'https://a.gov.tn/offices': 200 });
    const slow: LinkFetch = async (u, i) => { open++; peak = Math.max(peak, open); await new Promise((r) => setTimeout(r, 10)); try { return await w.fetch(u, i); } finally { open--; } };
    const results = await checkLinks(links, slow, { concurrency: 2 });
    assert.ok(peak <= 2, `at most 2 at a time (${peak})`);
    assert.deepEqual(results.map((r) => `${r.status}:${r.url}`), ['broken:https://a.gov.tn/gone', 'ok:https://a.gov.tn/offices', 'ok:https://a.gov.tn/ok', 'ok:https://e.gov.tn/start']);
    assert.deepEqual(results[0]!.citedBy, ['TN-CIV-001 v2']);
    const m = linkMetrics(results, Date.parse('2026-11-28T12:00:00Z'));
    assert.match(m, /^civora_directory_links_checked 4$/m);
    assert.match(m, /^civora_directory_links_broken 1$/m);
    assert.match(m, /^civora_directory_links_last_run_timestamp_seconds 1795867200$/m);
  });
});
