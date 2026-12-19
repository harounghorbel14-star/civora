'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { StepUpRequired } from '@/lib/core';
import { isLang, type Lang } from '@/lib/locales';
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
