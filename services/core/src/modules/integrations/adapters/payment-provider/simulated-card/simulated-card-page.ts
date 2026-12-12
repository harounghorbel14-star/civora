import { createHash } from 'node:crypto';
import type { SimulatedPage } from './simulated-card-gateway';

/**
 * The SIMULATED card gateway's payment page (Phase 8 week 3, docs/phase-8/01 §4.2): the page a real provider would
 * show, for development and tests only (decision P8-DEC1 (a)). It has no card field and asks for nothing: the citizen
 * approves or declines. It says plainly, in Arabic, French and English, that it is a simulation and that no money moves.
 * The texts are drafts for the native-speaker review (doc phase-6 R2), like every other text of the cell.
 */
export type PageLang = 'ar' | 'fr' | 'en';
export const PAGE_LANGS: readonly PageLang[] = ['ar', 'fr', 'en'];

const T: Record<PageLang, Record<string, string>> = {
  ar: {
    title: 'صفحة دفع تجريبية', banner: 'محاكاة: لا تُحوَّل أي أموال.',
    explain: 'تحلّ هذه الصفحة محلّ صفحة مزوّد الدفع لأغراض التطوير والاختبار فقط. لا تُدخل هنا أبدًا بيانات بطاقة.',
    merchant: 'التاجر', amount: 'المبلغ', approve: 'قبول الدفع (محاكاة)', decline: 'رفض الدفع (محاكاة)',
    awaiting: 'اختر ما يحدث لهذا الدفع.', declined: 'رُفضت المحاولة الأخيرة. يمكنك المحاولة مجددًا.',
    charged: 'تمت الموافقة على هذا الدفع.', closed: 'صفحة الدفع هذه مغلقة. لم يُخصم أي مبلغ.', back: 'العودة إلى CIVORA', languages: 'اللغة',
  },
  fr: {
    title: 'Page de paiement simulée', banner: 'SIMULATION : aucun argent ne circule.',
    explain: 'Cette page remplace celle d\'un prestataire de paiement, pour le développement et les tests uniquement. N\'y saisissez jamais de données de carte.',
    merchant: 'Marchand', amount: 'Montant', approve: 'Approuver le paiement (simulation)', decline: 'Refuser le paiement (simulation)',
    awaiting: 'Choisissez ce qu\'il advient de ce paiement.', declined: 'Le dernier essai a été refusé. Vous pouvez réessayer.',
    charged: 'Ce paiement a été approuvé.', closed: 'Cette page de paiement est fermée. Rien n\'a été débité.', back: 'Retour à CIVORA', languages: 'Langue',
  },
  en: {
    title: 'Simulated payment page', banner: 'SIMULATION: no money moves.',
    explain: 'This page stands in for a payment provider\'s page, for development and tests only. Never enter card details here.',
    merchant: 'Merchant', amount: 'Amount', approve: 'Approve the payment (simulated)', decline: 'Decline the payment (simulated)',
    awaiting: 'Choose what happens to this payment.', declined: 'The last try was declined. You can try again.',
    charged: 'This payment was approved.', closed: 'This payment page is closed. Nothing was charged.', back: 'Return to CIVORA', languages: 'Language',
  },
};
const NAMES: Record<PageLang, string> = { ar: 'العربية', fr: 'Français', en: 'English' };

// One fixed style sheet, allowed by its hash: the page runs no script and loads nothing.
const STYLE = 'body{font-family:system-ui,sans-serif;margin:0;background:#fff;color:#1b1b1b;line-height:1.5}'
  + 'main{max-width:36rem;margin:0 auto;padding:1rem}'
  + '.banner{background:#fff4d6;border:2px solid #8a5a00;color:#3d2800;padding:.75rem;font-weight:700}'
  + 'dl{display:grid;grid-template-columns:auto 1fr;gap:.25rem 1rem}dt{font-weight:700}dd{margin:0}'
  + 'button{font:inherit;padding:.6rem 1rem;margin:.25rem 0;border-radius:.25rem;border:2px solid #1b1b1b;cursor:pointer;min-width:12rem}'
  + '.approve{background:#0b5d1e;color:#fff;border-color:#0b5d1e}.decline{background:#fff;color:#8b0000;border-color:#8b0000}'
  + 'a{color:#0645ad}:focus-visible{outline:3px solid #1d70b8;outline-offset:2px}nav ul{list-style:none;padding:0;display:flex;gap:1rem}';
export const PAGE_STYLE_HASH = `sha256-${createHash('sha256').update(STYLE).digest('base64')}`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[c]!);

/** The amount in the currency's major unit, as the language writes it (TND: three decimals). */
export function formatAmount(minor: number, currency: string, lang: PageLang): string {
  const f = new Intl.NumberFormat(`${lang}-TN`, { style: 'currency', currency });
  const digits = f.resolvedOptions().maximumFractionDigits ?? 0;
  return f.format(minor / 10 ** digits);
}

/** The page's Content-Security-Policy: nothing loads; its form posts to itself, which sends the citizen back to CIVORA. */
export function pageCsp(returnUrl: string): string {
  return `default-src 'none'; style-src '${PAGE_STYLE_HASH}'; form-action 'self' ${new URL(returnUrl).origin}; frame-ancestors 'none'; base-uri 'none'`;
}

export function renderPage(input: { lang: PageLang; ref: string; page: SimulatedPage; token: string }): string {
  const { lang, ref, page, token } = input;
  const t = T[lang];
  const payable = page.state === 'awaiting' || page.state === 'declined';
  // Relative to the page itself (…/pay/<ref>): the form posts back to the same address.
  const self = `./${encodeURIComponent(ref)}`;
  const langs = PAGE_LANGS.map((l) => (l === lang
    ? `<li><span aria-current="true">${esc(NAMES[l])}</span></li>`
    : `<li><a href="${esc(self)}?lang=${l}" lang="${l}" hreflang="${l}">${esc(NAMES[l])}</a></li>`)).join('');
  const form = payable
    ? `<form method="post" action="${esc(self)}">`
      + `<input type="hidden" name="token" value="${esc(token)}"><input type="hidden" name="lang" value="${lang}">`
      + `<p><button class="approve" type="submit" name="outcome" value="approve">${esc(t.approve!)}</button></p>`
      + `<p><button class="decline" type="submit" name="outcome" value="decline">${esc(t.decline!)}</button></p></form>`
    : `<p><a href="${esc(page.returnUrl)}">${esc(t.back!)}</a></p>`;
  return '<!doctype html>'
    + `<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}"><head><meta charset="utf-8">`
    + '<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">'
    + `<title>${esc(t.title!)}</title><style>${STYLE}</style></head><body><main>`
    + `<nav aria-label="${esc(t.languages!)}"><ul>${langs}</ul></nav>`
    + `<h1>${esc(t.title!)}</h1>`
    + `<p class="banner" role="note">${esc(t.banner!)}</p><p>${esc(t.explain!)}</p>`
    + `<dl><dt>${esc(t.merchant!)}</dt><dd>${esc(page.merchant)}</dd><dt>${esc(t.amount!)}</dt><dd>${esc(formatAmount(page.amount, page.currency, lang))}</dd></dl>`
    + `<p role="status">${esc(t[page.state]!)}</p>${form}`
    + '</main></body></html>';
}

/** The language asked for (`?lang=`), else the first of the browser's this page speaks, else French. */
export function pageLang(query: unknown, acceptLanguage: string | undefined): PageLang {
  if (typeof query === 'string' && (PAGE_LANGS as readonly string[]).includes(query)) return query as PageLang;
  for (const part of (acceptLanguage ?? '').split(',')) {
    const l = part.trim().slice(0, 2).toLowerCase();
    if ((PAGE_LANGS as readonly string[]).includes(l)) return l as PageLang;
  }
  return 'fr';
}
