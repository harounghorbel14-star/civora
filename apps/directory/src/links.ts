import type { Snapshot } from './content';

/**
 * Link checking of the official sources (P5-T2; doc phase-5/05). Every source a published service cites, every office
 * source and every online service is fetched: redirects are followed by hand (at most 5) and must stay on https; a page
 * that answers 2xx is reachable; 4xx, 5xx, a timeout, a TLS or network error, a redirect to http or a loop is broken.
 * Run as its own job (`civora-directory check-links`), with the internet access the core does not have; it reads only
 * the public API and never sends anything about a person.
 */
export type LinkStatus = 'ok' | 'redirected' | 'broken';
export interface LinkResult {
  url: string;
  status: LinkStatus;
  /** The HTTP status of the last response, or 0 when there was none. */
  code: number;
  /** Where a redirect ended (status `redirected`). */
  finalUrl?: string;
  reason?: 'http-error' | 'timeout' | 'network' | 'not-https' | 'redirect-loop' | 'too-many-redirects';
  /** Where the link is cited: `TN-CIV-001 v3`, `office TUN-01`, `TN-CIV-001 online`. */
  citedBy: string[];
}

export type LinkFetch = (url: string, init: { method: string; redirect: 'manual'; signal: AbortSignal; headers: Record<string, string> }) => Promise<{ status: number; headers: { get(name: string): string | null } }>;

const UA = 'civora-directory-link-check/1 (+https://www.civora-cell.invalid/about/links)';

export async function checkLink(url: string, fetchFn: LinkFetch, opts: { timeoutMs?: number; maxRedirects?: number } = {}): Promise<Omit<LinkResult, 'citedBy'>> {
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const max = opts.maxRedirects ?? 5;
  const seen = new Set<string>();
  let current = url;
  for (let hop = 0; ; hop++) {
    if (!current.startsWith('https://')) return { url, status: 'broken', code: 0, reason: 'not-https', ...(hop ? { finalUrl: current } : {}) };
    if (seen.has(current)) return { url, status: 'broken', code: 0, reason: 'redirect-loop' };
    seen.add(current);
    let r;
    try {
      r = await fetchFn(current, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { 'user-agent': UA, accept: 'text/html,application/pdf,*/*;q=0.5' } });
    } catch (e) {
      const name = (e as { name?: string })?.name;
      return { url, status: 'broken', code: 0, reason: name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network' };
    }
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
      if (hop >= max) return { url, status: 'broken', code: r.status, reason: 'too-many-redirects' };
      current = new URL(r.headers.get('location')!, current).toString();
      continue;
    }
    if (r.status >= 200 && r.status < 300) return hop === 0 ? { url, status: 'ok', code: r.status } : { url, status: 'redirected', code: r.status, finalUrl: current };
    return { url, status: 'broken', code: r.status, reason: 'http-error' };
  }
}

/** Every link the published directory cites, with where it is cited. */
export function linksOf(snap: Snapshot): Map<string, string[]> {
  const links = new Map<string, string[]>();
  const cite = (url: string | null | undefined, by: string) => { if (url) links.set(url, [...(links.get(url) ?? []), by]); };
  for (const s of snap.services) {
    for (const v of s.versions.filter((x) => x.state === 'published')) {
      for (const src of v.sources) cite(src.url, `${v.content.code} v${v.content.version}`);
      cite(v.content.online_url, `${v.content.code} online`);
    }
  }
  for (const o of snap.offices) cite(o.source?.url, `office ${o.code}`);
  return links;
}

/** Checks every link, a few at a time (one site is not asked for many pages at once). */
export async function checkLinks(links: Map<string, string[]>, fetchFn: LinkFetch, opts: { concurrency?: number; timeoutMs?: number } = {}): Promise<LinkResult[]> {
  const todo = [...links.entries()].sort(([a], [b]) => a.localeCompare(b));
  const out: LinkResult[] = new Array(todo.length);
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < todo.length; i = next++) {
      const [url, citedBy] = todo[i]!;
      out[i] = { ...(await checkLink(url, fetchFn, { timeoutMs: opts.timeoutMs })), citedBy };
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(opts.concurrency ?? 4, todo.length)) }, worker));
  return out;
}

/** Prometheus text exposition of a run (for the node exporter's textfile collector or a push gateway). */
export function linkMetrics(results: LinkResult[], at: number): string {
  const n = (s: LinkStatus) => results.filter((r) => r.status === s).length;
  return [
    '# HELP civora_directory_links_checked Links of the published directory checked by the last run.',
    '# TYPE civora_directory_links_checked gauge', `civora_directory_links_checked ${results.length}`,
    '# HELP civora_directory_links_broken Links that did not answer 2xx over https (after redirects).',
    '# TYPE civora_directory_links_broken gauge', `civora_directory_links_broken ${n('broken')}`,
    '# HELP civora_directory_links_redirected Links that answer only after a redirect (to update in the source record).',
    '# TYPE civora_directory_links_redirected gauge', `civora_directory_links_redirected ${n('redirected')}`,
    '# HELP civora_directory_links_last_run_timestamp_seconds End of the last completed link check.',
    '# TYPE civora_directory_links_last_run_timestamp_seconds gauge', `civora_directory_links_last_run_timestamp_seconds ${Math.floor(at / 1000)}`,
    '',
  ].join('\n');
}
