'use client';

import { useEffect, useState } from 'react';
import jsQR from 'jsqr';
import { type OfflineResult, parseTrustList, statusUsableUntil, type TrustList, verifyOffline } from '@civora/offline-verify';

/** Where the page keeps the trust list between visits (public facts only: keys, types, signed status lists). */
const KEPT = 'civora.trust-list.v1';
const CACHE = 'civora-employer-v1';

function kept(): TrustList | null {
  try {
    const raw = localStorage.getItem(KEPT);
    return raw ? parseTrustList(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

/**
 * Phase 9 week 7 (P9-AC2, PV-31, PV-32; docs/phase-9/10): the employer checks a diploma's QR code with no network. The
 * page keeps the trust list it last fetched, and the check (issuer, signature, disclosures, expiry, status as of the
 * list) runs here, in the browser, with Web Crypto: nothing is sent anywhere. A photo of the QR code is read here too.
 * Texts come from the server, already translated.
 */
export function OfflineVerifier({ lang, text, claimNames, results }: {
  lang: string; text: Record<string, string>; claimNames: Record<string, string>; results: Record<string, string>;
}) {
  const [trust, setTrust] = useState<TrustList | null>(null);
  const [presentation, setPresentation] = useState('');
  const [result, setResult] = useState<OfflineResult | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTrust(kept());
    // The page and its scripts are kept by a service worker so the page opens with no network (public/employer-sw.js).
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/employer-sw.js', { scope: `/${lang}/employer` }).then(async () => {
        // With no network there is nothing newer to keep, and the page asks nothing of the server (week 8, doc 11 §2.1).
        if (!navigator.onLine) return;
        const own = (u: string) => { try { return new URL(u, location.href).origin === location.origin; } catch { return false; } };
        const assets = performance.getEntriesByType('resource').map((e) => e.name).filter((u) => own(u) && new URL(u).pathname.startsWith('/_next/static/'));
        const cache = await caches.open(CACHE);
        await Promise.all(assets.map((u) => cache.add(u).catch(() => undefined)));
        await cache.add(location.pathname).catch(() => undefined);
      }).catch(() => undefined);
    }
  }, [lang]);

  const date = (s: number) => new Date(s * 1000).toLocaleString(lang, { dateStyle: 'medium', timeStyle: 'short' });
  const until = trust ? statusUsableUntil(trust) : null;
  const stale = until !== null && until * 1000 < Date.now();

  async function refresh(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      const r = await fetch('/trust-list', { cache: 'no-store' });
      const list = r.ok ? parseTrustList(await r.json()) : null;
      if (!list) throw new Error('unavailable');
      try { localStorage.setItem(KEPT, JSON.stringify(list)); } catch { /* kept for this visit only */ }
      setTrust(list);
      setMessage(text.updated!);
    } catch {
      setMessage(text.updateFailed!);
    } finally {
      setBusy(false);
    }
  }

  async function check(value: string): Promise<void> {
    if (!trust) { setMessage(text.noTrustList!); return; }
    setResult(await verifyOffline(value.trim(), trust));
  }

  async function readPhoto(file: File | undefined): Promise<void> {
    setMessage(null);
    if (!file) return;
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(bitmap.width * scale);
      canvas.height = Math.round(bitmap.height * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('no canvas');
      ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(img.data, img.width, img.height);
      if (!code?.data) { setMessage(text.photoUnreadable!); return; }
      setPresentation(code.data);
      await check(code.data);
    } catch {
      setMessage(text.photoUnreadable!);
    }
  }

  const tone = !result ? 'info' : result.outcome === 'valid' ? 'success' : ['suspended', 'expired', 'status-unavailable'].includes(result.outcome) ? 'warning' : 'danger';
  return (
    <div className="stack">
      <section className="card" aria-labelledby="trust-title" data-testid="trust-list">
        <h2 id="trust-title">{text.trustTitle}</h2>
        {trust ? (
          <>
            <p data-testid="trust-kept">{text.trustKept!.replace('{date}', date(trust.issued_at)).replace('{count}', String(trust.issuers.length))}</p>
            {until !== null && <p className={stale ? 'notice notice-warning' : 'hint'} data-testid="trust-until" data-stale={stale}>{(stale ? text.trustStale! : text.trustUntil!).replace('{date}', date(until))}</p>}
            {trust.issuers.some((i) => i.simulated) && <p className="hint">{text.trustSimulated}</p>}
          </>
        ) : <p data-testid="trust-none">{text.trustNone}</p>}
        <button type="button" onClick={refresh} disabled={busy} data-testid="trust-refresh">{text.refresh}</button>
        {message && <p role="status" data-testid="employer-message">{message}</p>}
      </section>

      <section aria-labelledby="check-title">
        <h2 id="check-title">{text.checkTitle}</h2>
        <label>{text.photo} <input type="file" accept="image/*" onChange={(e) => void readPhoto(e.target.files?.[0])} data-testid="employer-photo" /></label>
        <label>{text.paste}
          <textarea rows={5} dir="ltr" spellCheck={false} autoComplete="off" value={presentation} onChange={(e) => setPresentation(e.target.value)} data-testid="employer-presentation" />
        </label>
        <button type="button" onClick={() => void check(presentation)} disabled={!presentation.trim()} data-testid="employer-check">{text.check}</button>
      </section>

      {result && (
        <section className={`notice notice-${tone}`} role="status" aria-live="polite" data-testid="employer-result" data-outcome={result.outcome}>
          <p><strong>{results[result.outcome] ?? result.outcome}</strong>{result.reason ? <> · <code dir="ltr">{result.reason}</code></> : null}</p>
          {result.issuer && <p>{text.issuer!.replace('{issuer}', result.issuer.name[lang as 'ar' | 'fr' | 'en'] ?? result.issuer.name.en)}{result.issuer.simulated ? ` ${text.simulated}` : ''}</p>}
          {result.claims && Object.keys(result.claims).length > 0 && (
            <dl className="summary" data-testid="employer-claims">
              {Object.entries(result.claims).filter(([k]) => claimNames[k]).map(([k, v]) => (<div key={k}><dt>{claimNames[k]}</dt><dd>{String(v)}</dd></div>))}
            </dl>
          )}
          {result.statusAsOf && <p className="hint">{text.statusAsOf!.replace('{date}', date(result.statusAsOf))}</p>}
        </section>
      )}
    </div>
  );
}
