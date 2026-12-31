#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { ContentError, coreFetcher, loadSnapshot } from './content';
import { checkLinks, type LinkFetch, linkMetrics, linksOf } from './links';
import { DirectoryServer } from './server';
import { buildSite, HEADERS } from './site';

/**
 * Generates the public directory (P5-A2) from the core's public API into a NEW directory:
 *   civora-directory --core http://civora-core:3000 --origin https://www.civora-cell.invalid --out /srv/directory/<id>
 * The output directory must not exist (or be empty): a run never edits the site being served. Deployment switches to
 * the new directory once the run has succeeded (doc phase-5/02). A service whose signature does not verify, or whose
 * cited sources or offices are missing, stops the run before anything is written (exit 2).
 * Also writes `_manifest.json` (every file with its SHA-256) and `_headers.json` (the response headers to serve).
 */
function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
}

/**
 * Link checking (P5-T2): civora-directory check-links --core <core URL> [--metrics <file>]
 * One JSON line per link that is not plainly reachable, a summary line, and the gauges for the monitoring stack.
 * Exit 0 when every link answers over https (redirects are reported, not failures), 1 when one is broken.
 */
export async function checkLinksMain(fetchFn: LinkFetch = fetch as unknown as LinkFetch): Promise<number> {
  const core = arg('core');
  if (!core) {
    process.stderr.write('usage: civora-directory check-links --core <core URL> [--metrics <file>]\n');
    return 64;
  }
  const snap = await loadSnapshot(coreFetcher(core));
  const results = await checkLinks(linksOf(snap), fetchFn);
  for (const r of results.filter((x) => x.status !== 'ok')) process.stdout.write(`${JSON.stringify(r)}\n`);
  const broken = results.filter((r) => r.status === 'broken').length;
  process.stdout.write(`${JSON.stringify({ msg: 'links checked', checked: results.length, broken, redirected: results.filter((r) => r.status === 'redirected').length })}\n`);
  const metrics = arg('metrics');
  if (metrics) writeFileSync(metrics, linkMetrics(results, Date.now()), { mode: 0o644 });
  return broken ? 1 : 0;
}

/**
 * Serving (P5-D3, P5-A2): civora-directory serve --core <core URL> --origin <https origin> [--port 8080]
 *   [--interval <seconds, 300>] [--link-check <seconds, 86400; 0 = off>] [--guide]
 * --guide links the Guide (served by the web app) from every page: only once its route is open on the gateway (Q10-4).
 * The verified site in memory, rebuilt when the published set changes; the previous site kept when a build is refused.
 */
export async function serveMain(): Promise<number> {
  const core = arg('core');
  const origin = arg('origin');
  if (!core || !origin) {
    process.stderr.write('usage: civora-directory serve --core <core URL> --origin <https origin> [--port 8080] [--interval 300] [--link-check 86400] [--guide]\n');
    return 64;
  }
  const linkCheck = Number(arg('link-check') ?? 86_400);
  const server = new DirectoryServer({
    get: coreFetcher(core), origin, guide: process.argv.includes('--guide'), intervalSeconds: Number(arg('interval') ?? 300), linkCheckSeconds: linkCheck,
    ...(linkCheck > 0 ? { linkFetch: fetch as unknown as LinkFetch } : {}),
  });
  const http = await server.start(Number(arg('port') ?? 8080));
  const stop = () => http.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  return new Promise<number>(() => undefined); // runs until stopped
}

export async function main(): Promise<number> {
  if (process.argv[2] === 'check-links') return checkLinksMain();
  if (process.argv[2] === 'serve') return serveMain();
  const core = arg('core');
  const origin = arg('origin');
  const out = arg('out');
  if (!core || !origin || !out) {
    process.stderr.write('usage: civora-directory --core <core URL> --origin <https origin> --out <new directory> [--guide]\n');
    return 64;
  }
  const dir = resolve(out);
  if (existsSync(dir) && readdirSync(dir).length) {
    process.stderr.write('the output directory exists and is not empty: write each build to a new directory\n');
    return 73;
  }
  let snap;
  try {
    snap = await loadSnapshot(coreFetcher(core));
  } catch (e) {
    if (e instanceof ContentError) {
      process.stderr.write(`refused, nothing written: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  const site = buildSite(snap, { origin, guide: process.argv.includes('--guide') });
  const manifest: Record<string, string> = {};
  for (const [p, content] of [...site.files.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    // The paths are checked when the site is built; check again that nothing lands outside the output directory.
    const target = resolve(dir, p);
    if (!target.startsWith(dir + sep)) throw new Error(`refusing to write outside the output directory: ${p}`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, { encoding: 'utf8', mode: 0o644 });
    manifest[p] = createHash('sha256').update(content, 'utf8').digest('hex');
  }
  writeFileSync(join(dir, '_manifest.json'), `${JSON.stringify({ services: snap.services.length, offices: snap.offices.length, files: manifest }, null, 2)}\n`);
  writeFileSync(join(dir, '_headers.json'), `${JSON.stringify(HEADERS, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify({ msg: 'directory generated', services: snap.services.length, offices: snap.offices.length, files: site.files.size })}\n`);
  return 0;
}

if (require.main === module) {
  main().then((code) => process.exit(code), (e: unknown) => {
    process.stderr.write(`failed: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  });
}
