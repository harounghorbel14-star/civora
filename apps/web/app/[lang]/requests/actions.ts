'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { CASE_TYPE, caseTypesOf, CODE, destinationOf, fieldOfSchemaError, intakeFromForm, stepNotice, UUID } from '@/lib/cases';
import { StepUpRequired } from '@/lib/core';
import { isLang, type Lang } from '@/lib/locales';
import { FEE_CODE, intentOf, paymentNotice, providerPage } from '@/lib/payments';
import { config, core, currentSession, loginUrl, store } from '@/server/context';

/**
 * The citizen's request actions (P6-D2): send a request, take one of the applicant's steps (send it back after a
 * correction, withdraw it), mark a message read. POST from this site only (server actions), post/redirect/get. The
 * intake is checked here against the case type's schema for a helpful answer, and again by the core, which decides.
 */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string) : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function citizen(lang: Lang, page: string) {
  if (config().appMode !== 'citizen') redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  return s;
}

/** A new request: the case type, where it goes (institution and area), and the intake form. */
export async function openRequest(form: FormData): Promise<void> {
  const lang = langOf(form);
  const caseType = str(form, 'caseType');
  if (!CASE_TYPE.test(caseType)) redirect(`/${lang}/requests/new`);
  const page = `/${lang}/requests/new?caseType=${caseType}`;
  const s = await citizen(lang, page);
  const types = await core(s, '/v1/case-types', page);
  const ct = types.status === 200 ? caseTypesOf(types.body).find((c) => c.code === caseType) : undefined;
  if (!ct) redirect(`/${lang}/requests/new?notice=requestUnavailable`);
  const values: Record<string, string> = {};
  for (const [k, v] of form.entries()) if (k.startsWith('intake.') && typeof v === 'string') values[k] = v.slice(0, 2000);
  const where = destinationOf(str(form, 'where'));
  const { intake, invalid } = intakeFromForm(ct, (name) => values[name] ?? null);
  if (!where) invalid.unshift('where');
  const keep = (notice: string, bad: string[]): never => {
    store().update(s.id, { requestDraft: { caseType, values: { ...values, where: str(form, 'where').slice(0, 200) }, invalid: bad, at: Date.now() } });
    redirect(`${page}&notice=${notice}`);
  };
  if (invalid.length || !where) keep('requestInvalid', invalid);
  try {
    const r = await core<{ id?: string; errors?: string[] }>(s, '/v1/cases', page, { method: 'POST', body: { tenantId: where!.tenantId, caseType, jurisdiction: where!.jurisdiction, intake } });
    if (r.status === 201 && typeof r.body?.id === 'string' && UUID.test(r.body.id)) {
      store().update(s.id, { requestDraft: undefined });
      redirect(`/${lang}/requests/${r.body.id}?notice=requestSent`);
    }
    // The core names the fields its schema check refused ("/<field> must ..." or "must have required property '<field>'");
    // a refusal without them is about where the request goes.
    const named = Array.isArray(r.body?.errors) ? r.body!.errors.map((e) => fieldOfSchemaError(String(e))).filter((x): x is string => !!x) : [];
    keep(r.status === 400 && named.length ? 'requestInvalid' : r.status === 400 || r.status === 404 ? 'requestNotOffered' : stepNotice(r.status, '', 'request'), named);
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}&notice=stepUp`);
    throw e;
  }
}

/** One of the applicant's own steps on their request, at the version the page showed. */
export async function requestStep(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'id'), version = Number(str(form, 'version')), transition = str(form, 'transition');
  if (!UUID.test(id) || !Number.isInteger(version) || version < 1 || !CODE.test(transition)) redirect(`/${lang}/requests?notice=requestInvalid`);
  const page = `/${lang}/requests/${id}`;
  const s = await citizen(lang, page);
  try {
    const r = await core(s, `/v1/cases/${id}/transitions`, page, { method: 'POST', body: { transition, expectedVersion: version } });
    redirect(`${page}?notice=${stepNotice(r.status, 'requestUpdated', 'request')}`);
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
}

/**
 * Pay a fee of one of the citizen's requests (Phase 8 week 3; P8-F1, P8-API1). The key comes with the form, made when
 * the page was shown: a second press, or a retry after a lost answer, starts no second payment (the core returns the
 * first). The core takes the amount from the fee, never from here, and asks for a recent sign-in. The citizen goes to
 * the provider's page only when its origin is one this deployment knows (PAYMENT_PAGE_ORIGINS); otherwise to the
 * payment's page here. SIMULATED provider only (P8-DEC1 (a)).
 */
export async function payFee(form: FormData): Promise<void> {
  const lang = langOf(form);
  const caseId = str(form, 'caseId'), feeCode = str(form, 'feeCode'), key = str(form, 'key');
  if (!UUID.test(caseId) || !FEE_CODE.test(feeCode) || !UUID.test(key)) redirect(`/${lang}/requests?notice=requestInvalid`);
  const page = `/${lang}/requests/${caseId}`;
  const s = await citizen(lang, page);
  let r: Awaited<ReturnType<typeof core>>;
  try {
    r = await core(s, '/v1/payment-intents', page, { method: 'POST', body: { caseId, feeCode }, idempotencyKey: key });
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
  const intent = r.status === 200 || r.status === 201 ? intentOf(r.body) : null;
  if (intent && intent.caseId === caseId) {
    store().update(s.id, { paymentReturn: { intentId: intent.id, lang } });
    redirect(providerPage(intent.redirectUrl, config().paymentPageOrigins) ?? `/${lang}/payments/${intent.id}`);
  }
  redirect(`${page}?notice=${paymentNotice(r.status, r.body)}`);
}

/** Mark one of the citizen's messages as read. */
export async function markMessageRead(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'id');
  const page = `/${lang}/notifications`;
  if (!UUID.test(id)) redirect(`${page}?notice=invalid`);
  const s = await citizen(lang, page);
  const r = await core(s, `/v1/me/notifications/${id}/read`, page, { method: 'POST' });
  redirect(`${page}?notice=${r.status === 204 ? 'messageRead' : 'error'}`);
}
