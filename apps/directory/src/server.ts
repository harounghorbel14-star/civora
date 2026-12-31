import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { type Fetcher, loadSnapshot } from './content';
import { checkLinks, type LinkFetch, type LinkResult, linkMetrics, linksOf } from './links';
import { buildSite, HEADERS } from './site';

/**
 * Serving the public directory in a cell (P5-D3, P5-A2; doc phase-5/06): `civora-directory serve`. The site lives in
 * memory and is replaced whole, only by a build whose every signature verified (the generator fails closed): readers
 * always get one complete, verified site, the last good one when a rebuild is refused. The core's published set is
 * polled every `intervalSeconds` and a change (a publication, a withdrawal) triggers a rebuild, so a published version
 * reaches the public pages within that interval. The link check of the official sources runs here too (P5-T2), daily:
 * this service has the internet access the core does not.
 */
export interface DirectoryServerOptions {
  get: Fetcher;
  origin: string;
  /** Link the Guide from the pages (Phase 10 work package 8): off until the founder opens its route (Q10-4). */
  guide?: boolean;
  intervalSeconds?: number;
  linkCheckSeconds?: number;
  linkFetch?: LinkFetch;
  log?: (entry: Record<string, unknown>) => void;
  now?: () => number;
}

const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8', xml: 'application/xml; charset=utf-8', txt: 'text/plain; charset=utf-8',
  json: 'application/json', svg: 'image/svg+xml',
};

export class DirectoryServer {
  private site: Map<string, string> | null = null;
  private fingerprint = '';
  private builtAt = 0;
  private buildFailures = 0;
  private lastFailureAt = 0;
  private services = 0;
  private links: { results: LinkResult[]; at: number } | null = null;
  private timers: NodeJS.Timeout[] = [];
  private building: Promise<void> | null = null;

  constructor(private readonly o: DirectoryServerOptions) {}

  private log(entry: Record<string, unknown>): void { (this.o.log ?? ((e) => process.stdout.write(`${JSON.stringify(e)}\n`)))({ ts: new Date().toISOString(), service: 'civora-directory', ...entry }); }
  private now(): number { return this.o.now ? this.o.now() : Date.now(); }

  /** What the published set is now: the list of services and their versions (cheap to read, changes on publication). */
  private async currentFingerprint(): Promise<string> {
    const list = await this.o.get('/v1/services') as { code: string }[];
    const versions = await Promise.all((Array.isArray(list) ? list : []).map(async (s) => [s.code, await this.o.get(`/v1/services/${encodeURIComponent(s.code)}/versions`)]));
    const offices = await this.o.get('/v1/offices');
    return createHash('sha256').update(JSON.stringify([versions, offices])).digest('hex');
  }

  /** Rebuilds when the published set changed (or on the first run). A refused build keeps the site being served. */
  async refresh(force = false): Promise<void> {
    if (this.building) return this.building;
    this.building = (async () => {
      try {
        const fp = await this.currentFingerprint();
        if (!force && fp === this.fingerprint && this.site) return;
        const snap = await loadSnapshot(this.o.get);
        const site = buildSite(snap, { origin: this.o.origin, guide: this.o.guide === true });
        this.site = site.files; // one assignment: readers see the old site or the new one, never a mix
        this.fingerprint = fp;
        this.builtAt = this.now();
        this.services = snap.services.length;
        this.log({ msg: 'directory built', services: snap.services.length, offices: snap.offices.length, files: site.files.size });
      } catch (e) {
        this.buildFailures++;
        this.lastFailureAt = this.now();
        this.log({ level: 'error', msg: 'directory build refused; the previous site is still served', reason: String((e as Error)?.message ?? e).slice(0, 200) });
      } finally {
        this.building = null;
      }
    })();
    return this.building;
  }

  async checkLinksNow(): Promise<void> {
    if (!this.o.linkFetch) return;
    try {
      const snap = await loadSnapshot(this.o.get);
      const results = await checkLinks(linksOf(snap), this.o.linkFetch);
      this.links = { results, at: this.now() };
      for (const r of results.filter((x) => x.status !== 'ok')) this.log({ msg: 'link check', ...r });
      this.log({ msg: 'links checked', checked: results.length, broken: results.filter((r) => r.status === 'broken').length });
    } catch (e) {
      this.log({ level: 'error', msg: 'link check failed', reason: String((e as Error)?.message ?? e).slice(0, 200) });
    }
  }

  metrics(): string {
    const lines = [
      '# HELP civora_directory_site_loaded 1 when a verified site is being served.', '# TYPE civora_directory_site_loaded gauge', `civora_directory_site_loaded ${this.site ? 1 : 0}`,
      '# HELP civora_directory_build_timestamp_seconds When the site being served was built.', '# TYPE civora_directory_build_timestamp_seconds gauge', `civora_directory_build_timestamp_seconds ${Math.floor(this.builtAt / 1000)}`,
      '# HELP civora_directory_build_failures_total Builds refused (a signature, a source or an office did not check out).', '# TYPE civora_directory_build_failures_total counter', `civora_directory_build_failures_total ${this.buildFailures}`,
      '# HELP civora_directory_build_last_failure_timestamp_seconds When the last build was refused (0: never).', '# TYPE civora_directory_build_last_failure_timestamp_seconds gauge', `civora_directory_build_last_failure_timestamp_seconds ${Math.floor(this.lastFailureAt / 1000)}`,
      '# HELP civora_directory_services Published services on the site being served.', '# TYPE civora_directory_services gauge', `civora_directory_services ${this.services}`,
      '',
    ].join('\n');
    return this.links ? lines + linkMetrics(this.links.results, this.links.at) : lines;
  }

  /** The HTTP handler: the site's files with the production headers; /healthz and /metrics for the platform. */
  handle(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://directory.invalid');
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, { allow: 'GET, HEAD' }).end(); return; }
    if (url.pathname === '/healthz') { res.writeHead(this.site ? 200 : 503, { 'content-type': 'text/plain' }).end(this.site ? 'ok' : 'no site yet'); return; }
    if (url.pathname === '/metrics') { res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4' }).end(this.metrics()); return; }
    const site = this.site;
    if (!site) { res.writeHead(503, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8', 'retry-after': '30' }).end('The directory is being prepared.'); return; }
    let p: string;
    try { p = decodeURIComponent(url.pathname).replace(/^\/+/, ''); } catch { res.writeHead(400).end(); return; }
    if (p.split('/').some((seg) => seg === '..' || seg.startsWith('.'))) { res.writeHead(404, HEADERS).end(); return; }
    const key = site.has(p) ? p : site.has(`${p.replace(/\/?$/, '/')}index.html`) ? `${p.replace(/\/?$/, '/')}index.html` : null;
    if (!key) { res.writeHead(404, { ...HEADERS, 'content-type': 'text/plain; charset=utf-8' }).end('Not found'); return; }
    if (key.endsWith('index.html') && !url.pathname.endsWith('/') && !url.pathname.endsWith('.html')) {
      res.writeHead(301, { ...HEADERS, location: `${url.pathname}/` }).end(); return; // one address per page
    }
    const body = site.get(key)!;
    const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 27)}"`;
    const headers = { ...HEADERS, 'content-type': TYPES[key.split('.').pop()!] ?? 'application/octet-stream', etag, 'cache-control': 'public, max-age=300' };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers).end(); return; }
    res.writeHead(200, headers).end(req.method === 'HEAD' ? undefined : body);
  }

  async start(port: number, host = '0.0.0.0'): Promise<Server> {
    await this.refresh(true);
    const server = createServer((req, res) => this.handle(req, res));
    await new Promise<void>((r) => server.listen(port, host, r));
    const every = Math.max(10, this.o.intervalSeconds ?? 300) * 1000;
    this.timers.push(setInterval(() => { void this.refresh(); }, every));
    if (this.o.linkFetch && (this.o.linkCheckSeconds ?? 86_400) > 0) {
      setTimeout(() => { void this.checkLinksNow(); }, 60_000).unref();
      this.timers.push(setInterval(() => { void this.checkLinksNow(); }, Math.max(3600, this.o.linkCheckSeconds ?? 86_400) * 1000));
    }
    for (const t of this.timers) t.unref();
    server.on('close', () => { for (const t of this.timers) clearInterval(t); });
    return server;
  }
}
