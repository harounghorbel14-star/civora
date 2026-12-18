'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { StepUpRequired } from '@/lib/core';
import { isLang, type Lang } from '@/lib/locales';
import { chosenClaims, daysOf, presentationOf, shareNotice, sharedOf } from '@/lib/diploma-share';
import { RECEIPT_CREDENTIAL_CONFIGURATION } from '@/lib/payments';
import { HOLDER_REASONS, offerOf, outcomeOf, requestOf, scannedPresentation } from '@/lib/wallet';
import { config, core, currentSession, loginUrl, store } from '@/server/context';

/** Wallet and verifier actions (Phase 4; doc phase-4/09): POST from this site only (server actions), post/redirect/get. */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string) : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function signedIn(lang: Lang, page: string) {
  const s = await currentSession();
  if (!s) redirect(loginUrl(`/${lang}/${page}`));
  return s;
}

/** P4-F1: an offer for one of the configured issuers; its QR and code are kept in the session and shown once. */
export async function requestOffer(form: FormData): Promise<void> {
  const lang = langOf(form);
  const s = await signedIn(lang, 'wallet');
  const slug = str(form, 'slug');
  const configId = str(form, 'config');
  if (config().appMode !== 'citizen' || !config().walletIssuers.includes(slug) || !SLUG.test(slug) || !/^[a-z0-9][a-z0-9-]{1,80}$/.test(configId)) redirect(`/${lang}/wallet?notice=invalid`);
  const r = await core<Record<string, unknown>>(s, `/v1/issuers/${slug}/credential-offers`, `/${lang}/wallet`, { method: 'POST', body: { credential_configuration_id: configId } });
  const offer = r.status === 201 ? offerOf(r.body) : null;
  if (!offer) redirect(`/${lang}/wallet?notice=offerFailed`);
  store().update(s.id, { walletOffer: offer });
  redirect(`/${lang}/wallet`);
}

/**
 * Phase 8 week 4 (P8-F2): one of the citizen's receipts as a wallet credential, from the receipt's own page. The issuer
 * is WALLET_RECEIPT_ISSUER; the core checks that the receipt is the caller's (else 404) and makes the claims from it.
 * A PROTOTYPE like the receipt (Q8-4). The offer's QR and code are kept in the session and shown once on the wallet page.
 */
export async function offerReceipt(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'receipt');
  const page = UUID.test(id) ? `receipts/${id}` : 'receipts';
  const s = await signedIn(lang, page);
  const slug = config().walletReceiptIssuer;
  if (config().appMode !== 'citizen' || !slug || !UUID.test(id)) redirect(`/${lang}/receipts?notice=invalid`);
  const r = await core<Record<string, unknown>>(s, `/v1/issuers/${slug}/credential-offers`, `/${lang}/${page}`,
    { method: 'POST', body: { credential_configuration_id: RECEIPT_CREDENTIAL_CONFIGURATION, subject_ref: id } });
  const offer = r.status === 201 ? offerOf(r.body) : null;
  if (!offer) redirect(`/${lang}/${page}?notice=offerFailed`);
  store().update(s.id, { walletOffer: offer });
  redirect(`/${lang}/wallet`);
}

/** P4-F5: the holder revokes a credential issued to them; the core asks for a recent sign-in first. */
export async function revokeIssued(form: FormData): Promise<void> {
  const lang = langOf(form);
  const s = await signedIn(lang, 'wallet');
  const id = str(form, 'id');
  const reason = str(form, 'reason');
  if (!UUID.test(id) || !(HOLDER_REASONS as readonly string[]).includes(reason)) redirect(`/${lang}/wallet?notice=invalid`);
  try {
    const r = await core(s, `/v1/wallet/issued/${id}:revoke`, `/${lang}/wallet`, { method: 'POST', body: { reason } });
    redirect(`/${lang}/wallet?notice=${r.status === 200 ? 'walletRevoked' : 'invalid'}`);
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`/${lang}/wallet?notice=stepUp`);
    throw e;
  }
}

/** P4-D3: a presentation request for this institution's verifier, kept in the session for its QR code. */
export async function createVerifierRequest(form: FormData): Promise<void> {
  const lang = langOf(form);
  const s = await signedIn(lang, 'verifier');
  const cfg = config();
  const vct = str(form, 'vct');
  const claims = form.getAll('claim').filter((v): v is string => typeof v === 'string');
  if (cfg.appMode !== 'verifier' || !vct || claims.length < 1 || claims.length > 40) redirect(`/${lang}/verifier?notice=invalid`);
  const r = await core<Record<string, unknown>>(s, '/v1/oid4vp/requests', `/${lang}/verifier`, { method: 'POST', body: { client_id: cfg.verifierClientId, vct, claims } });
  const req = r.status === 201 ? requestOf(r.body) : null;
  if (!req) redirect(`/${lang}/verifier?notice=invalid`);
  const open = Object.fromEntries(Object.entries(s.verifierRequests ?? {}).filter(([, v]) => Date.parse(v.expiresAt) > Date.now()).slice(-9));
  store().update(s.id, { verifierRequests: { ...open, [req.id]: { authorizationRequest: req.authorizationRequest, expiresAt: req.expiresAt } } });
  redirect(`/${lang}/verifier/requests/${req.id}`);
}

/** P4-F3: the holder's phone shows the presentation as a QR code; the verifier's scanner types it into the form. */
export async function submitScanned(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'id');
  const s = await signedIn(lang, UUID.test(id) ? `verifier/requests/${id}` : 'verifier');
  if (config().appMode !== 'verifier' || !UUID.test(id)) redirect(`/${lang}/verifier?notice=invalid`);
  const presentation = scannedPresentation(form.get('presentation'));
  if (!presentation) redirect(`/${lang}/verifier/requests/${id}?notice=scanInvalid`);
  const r = await core(s, '/v1/verify', `/${lang}/verifier/requests/${id}`, { method: 'POST', body: { request_id: id, presentation } });
  if (r.status === 200 && outcomeOf(r.body)) store().update(s.id, { verifierOutcome: { id, body: r.body } });
  redirect(`/${lang}/verifier/requests/${id}`);
}

/**
 * Phase 9 week 6 (PV-26, PV-27; docs/phase-9/09): the signed-in graduate collects a diploma with the code their
 * university gave them. The code goes to the core in the body only; the core counts wrong codes (10 a day).
 */
export async function collectDiploma(form: FormData): Promise<void> {
  const lang = langOf(form);
  const s = await signedIn(lang, 'wallet');
  if (config().appMode !== 'citizen') redirect(`/${lang}`);
  const code = str(form, 'code').slice(0, 40);
  const r = await core(s, '/v1/wallet/diplomas:collect', `/${lang}/wallet`, { method: 'POST', body: { code } });
  const outcome = r.status === 200 && r.body && typeof (r.body as { outcome?: unknown }).outcome === 'string' ? (r.body as { outcome: string }).outcome : null;
  const notice = outcome === 'collected' ? 'diplomaCollected' : outcome === 'already-yours' ? 'diplomaAlreadyYours'
    : r.status === 400 || r.status === 404 ? 'diplomaWrongCode' : r.status === 429 ? 'diplomaTooManyCodes' : 'diplomaUnavailable';
  redirect(`/${lang}/wallet?notice=${notice}#diplomas`);
}

/**
 * Phase 9 week 7 (P9-F5, PV-29; docs/phase-9/10): a verification link for one of the graduate's diplomas, with the
 * claims they chose and how long it works. The core returns its token once; it is kept in the session and shown once on
 * the diploma's page, never in a URL of this site's own pages.
 */
export async function shareDiploma(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'diploma');
  const page = `wallet/diplomas/${UUID.test(id) ? id : ''}`;
  const s = await signedIn(lang, page);
  const claims = chosenClaims(form.getAll('claim'));
  const days = daysOf(str(form, 'days'));
  if (config().appMode !== 'citizen' || !UUID.test(id)) redirect(`/${lang}/wallet?notice=invalid#diplomas`);
  if (!claims || !days) redirect(`/${lang}/${page}?notice=diplomaChooseClaims`);
  const r = await core<Record<string, unknown>>(s, `/v1/wallet/diplomas/${id}:share`, `/${lang}/${page}`, { method: 'POST', body: { claims, days } });
  const made = r.status === 201 ? sharedOf(r.body) : null;
  if (!made) redirect(`/${lang}/${page}?notice=${shareNotice(r.status === 201 ? 502 : r.status, codeOf(r.body))}`);
  store().update(s.id, { diplomaShare: { diploma: id, token: made.token, claims: made.claims, expiresAt: made.expiresAt } });
  redirect(`/${lang}/${page}?notice=diplomaShared#share`);
}

/** The graduate switches a link off now (PV-29). */
export async function stopDiplomaLink(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'diploma');
  const link = str(form, 'link');
  const page = `wallet/diplomas/${UUID.test(id) ? id : ''}`;
  const s = await signedIn(lang, page);
  if (config().appMode !== 'citizen' || !UUID.test(id) || !UUID.test(link)) redirect(`/${lang}/wallet?notice=invalid#diplomas`);
  const r = await core(s, `/v1/wallet/diploma-links/${link}:stop`, `/${lang}/${page}`, { method: 'POST' });
  redirect(`/${lang}/${page}?notice=${r.status === 204 ? 'diplomaLinkStopped' : r.status === 404 ? 'diplomaLinkGone' : 'diplomaUnavailable'}#links`);
}

/** PV-32: the diploma with the chosen claims, for the QR code an employer checks offline; shown once on the page. */
export async function showDiplomaQr(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'diploma');
  const page = `wallet/diplomas/${UUID.test(id) ? id : ''}`;
  const s = await signedIn(lang, page);
  const claims = chosenClaims(form.getAll('claim'));
  if (config().appMode !== 'citizen' || !UUID.test(id)) redirect(`/${lang}/wallet?notice=invalid#diplomas`);
  if (!claims) redirect(`/${lang}/${page}?notice=diplomaChooseClaims#offline`);
  const r = await core<Record<string, unknown>>(s, `/v1/wallet/diplomas/${id}:present`, `/${lang}/${page}`, { method: 'POST', body: { claims } });
  const presentation = r.status === 200 ? presentationOf(r.body) : null;
  if (!presentation) redirect(`/${lang}/${page}?notice=${shareNotice(r.status === 200 ? 502 : r.status, codeOf(r.body))}#offline`);
  store().update(s.id, { diplomaQr: { diploma: id, presentation, claims } });
  redirect(`/${lang}/${page}#offline`);
}

/** An offer of a copy of the diploma bound to the graduate's wallet key (OpenID4VCI); its QR and code are shown once. */
export async function offerDiplomaCopy(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'diploma');
  const page = `wallet/diplomas/${UUID.test(id) ? id : ''}`;
  const s = await signedIn(lang, page);
  if (config().appMode !== 'citizen' || !UUID.test(id)) redirect(`/${lang}/wallet?notice=invalid#diplomas`);
  const r = await core<Record<string, unknown>>(s, `/v1/wallet/diplomas/${id}:offer`, `/${lang}/${page}`, { method: 'POST' });
  const offer = r.status === 201 ? offerOf(r.body) : null;
  if (!offer) redirect(`/${lang}/${page}?notice=${shareNotice(r.status === 201 ? 502 : r.status, codeOf(r.body))}#copy`);
  store().update(s.id, { diplomaOffer: { diploma: id, ...offer } });
  redirect(`/${lang}/${page}#copy`);
}

function codeOf(body: unknown): string | null {
  return body && typeof body === 'object' && typeof (body as { code?: unknown }).code === 'string' ? (body as { code: string }).code : null;
}
