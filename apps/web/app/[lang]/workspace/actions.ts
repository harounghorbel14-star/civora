'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { CODE, stepNotice, UUID } from '@/lib/cases';
import { StepUpRequired } from '@/lib/core';
import { counterScopesOf } from '@/lib/counter-mandate';
import { codesOf, decisionNotice, REJECT_REASONS, REVOKE_REASONS, UUID as DIPLOMA_UUID } from '@/lib/diplomas';
import { draftNotice, reviewFrom } from '@/lib/drafts';
import { isLang, type Lang } from '@/lib/locales';
import { casePaymentsOf, parseAmount, REFUND_REASONS, refundNotice, refundOf } from '@/lib/payments';
import { dayOf, runNotice, runOf } from '@/lib/reconciliation';
import { config, core, currentSession, loginUrl, store } from '@/server/context';

/**
 * The Workspace's actions (P6-D1, P6-F3): take a request, give it to a member of the office, record a step. POST from
 * this site only (server actions), post/redirect/get. The core decides everything (Cedar, the workflow engine, the
 * database's own checks); `expectedVersion` is the version the page showed, so a change made meanwhile is a conflict,
 * not a step taken on something the officer did not see.
 */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string) : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function caseForm(form: FormData) {
  const lang = langOf(form);
  const id = str(form, 'id'), version = Number(str(form, 'version'));
  if (config().appMode !== 'workspace') redirect(`/${lang}`);
  if (!UUID.test(id) || !Number.isInteger(version) || version < 1) redirect(`/${lang}/workspace?notice=wsInvalid`);
  const page = `/${lang}/workspace/cases/${id}`;
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  return { lang, id, version, page, s, back: (notice: string): never => redirect(`${page}?notice=${notice}`) };
}

async function call(f: Awaited<ReturnType<typeof caseForm>>, path: string, body: unknown, done: string): Promise<void> {
  try {
    const r = await core(f.s, path, f.page, { method: 'POST', body });
    f.back(stepNotice(r.status, done, 'ws'));
  } catch (e) {
    if (e instanceof StepUpRequired) f.back('stepUp');
    throw e;
  }
}

/** An officer takes a request of their office that nobody holds. */
export async function claimCase(form: FormData): Promise<void> {
  const f = await caseForm(form);
  await call(f, `/v1/workspace/cases/${f.id}:assign`, { expectedVersion: f.version }, 'wsClaimed');
}

/** The officer who handles the request asks the assistant to read one of its documents (P10-WAI; Cedar AG1 in the core). */
export async function askAssistant(form: FormData): Promise<void> {
  const f = await caseForm(form);
  const documentId = str(form, 'documentId');
  if (!UUID.test(documentId)) f.back('wsInvalid');
  const r = await core(f.s, `/v1/workspace/cases/${f.id}/documents/${documentId}/drafts`, f.page, { method: 'POST', body: {} });
  f.back(draftNotice(r.status, 'wsDraftAsked'));
}

/** The officer's own check of a reading, field by field, or the whole reading set aside (Cedar AG3). Never a value. */
export async function reviewAssistant(form: FormData): Promise<void> {
  const f = await caseForm(form);
  const draftId = str(form, 'draftId'), aside = str(form, 'do') === 'aside';
  if (!UUID.test(draftId)) f.back('wsInvalid');
  const review = reviewFrom(form.getAll('field').map(String), (k) => str(form, k) || null, aside);
  if (!review) return f.back('wsDraftIncomplete');
  const r = await core(f.s, `/v1/workspace/cases/${f.id}/drafts/${draftId}:review`, f.page, { method: 'POST', body: review });
  f.back(draftNotice(r.status, aside ? 'wsDraftAside' : 'wsDraftReviewed'));
}

/** A supervisor of the office gives the request to one of its members. */
export async function assignCase(form: FormData): Promise<void> {
  const f = await caseForm(form);
  const assignee = str(form, 'assignee');
  if (!UUID.test(assignee)) f.back('wsInvalid');
  await call(f, `/v1/workspace/cases/${f.id}:assign`, { expectedVersion: f.version, assignee }, 'wsAssigned');
}

/** One step of the workflow, with the reason code it needs (correction or refusal) and an internal note. */
export async function recordStep(form: FormData): Promise<void> {
  const f = await caseForm(form);
  const transition = str(form, 'transition'), reasonCode = str(form, 'reasonCode'), note = str(form, 'note').trim();
  const needs = str(form, `needs-${transition}`);
  if (!CODE.test(transition) || (reasonCode && !CODE.test(reasonCode)) || note.length > 2000) f.back('wsInvalid');
  if ((needs === 'correction' || needs === 'rejection') && !reasonCode) f.back('wsReasonNeeded');
  await call(f, `/v1/cases/${f.id}/transitions`, {
    transition, expectedVersion: f.version, ...(reasonCode ? { reasonCode } : {}), ...(note ? { note } : {}),
  }, 'wsRecorded');
}

/**
 * Phase 8 week 4 (P8-F3; doc phase-8/01 §2.6): a supervisor starts a refund of a charge of this case. The amount typed
 * is read in the currency's minor units as the core states them (never through floating point). The Idempotency-Key
 * was made when the page was shown, so a second click or a retry finds the same refund. The core decides: Cedar
 * `payment:refund` for the office that holds the case, a recent sign-in, what is left to refund, and whether a second
 * supervisor must approve (a PROPOSED DEFAULT threshold pending Q8-5). SIMULATED provider only.
 */
export async function requestRefund(form: FormData): Promise<void> {
  const f = await caseForm(form);
  const intentId = str(form, 'intentId'), key = str(form, 'key'), reason = str(form, 'reason');
  if (!UUID.test(intentId) || !UUID.test(key) || !(REFUND_REASONS as readonly string[]).includes(reason)) f.back('wsInvalid');
  const p = await core(f.s, `/v1/cases/${f.id}/payments`, f.page);
  const pay = p.status === 200 ? casePaymentsOf(p.body) : null;
  if (!pay) return f.back(p.status === 404 ? 'wsNotFound' : 'wsUnavailable');
  if (!pay.charges.some((c) => c.intentId === intentId)) f.back('wsNotFound');
  const amount = parseAmount(str(form, 'amount'), pay.minorUnits);
  if (amount === null) return f.back('refundAmount');
  let r: Awaited<ReturnType<typeof core>>;
  try {
    r = await core(f.s, `/v1/payment-intents/${intentId}/refunds`, f.page, { method: 'POST', body: { amount, reason }, idempotencyKey: key });
  } catch (e) {
    if (e instanceof StepUpRequired) f.back('stepUp');
    throw e;
  }
  const refund = r.status === 200 || r.status === 201 ? refundOf(r.body) : null;
  f.back(refund ? (refund.state === 'awaiting-approval' ? 'refundAwaiting' : 'refundSent') : refundNotice(r.status, r.body));
}

/** P8-F3: a second supervisor approves or rejects a refund awaiting approval (four eyes: the core refuses the one who asked). */
export async function decideRefund(form: FormData): Promise<void> {
  const f = await caseForm(form);
  const refundId = str(form, 'refundId'), decision = str(form, 'decision');
  if (!UUID.test(refundId) || (decision !== 'approve' && decision !== 'reject')) f.back('wsInvalid');
  let r: Awaited<ReturnType<typeof core>>;
  try {
    r = await core(f.s, `/v1/payment-refunds/${refundId}/decision`, f.page, { method: 'POST', body: { decision } });
  } catch (e) {
    if (e instanceof StepUpRequired) f.back('stepUp');
    throw e;
  }
  f.back(r.status === 200 && refundOf(r.body) ? (decision === 'approve' ? 'refundApproved' : 'refundRejected') : refundNotice(r.status, r.body));
}

const RECOVERY_NOTICE: Record<string, string> = { recovered: 'wsRecovered', 'not-matched': 'wsRecoveryNoMatch', limited: 'wsRecoveryLimited' };

/**
 * Recovery at a counter (R2): the agent typed what the identity document shows. The core checks the agent's role and
 * recent sign-in, compares and decides. What was typed goes to the core only, never into a URL or a log here.
 */
export async function recoverAtCounter(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/recovery`;
  if (config().appMode !== 'workspace') redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  const body = {
    email: str(form, 'email'), documentType: str(form, 'documentType'), documentNumber: str(form, 'documentNumber'),
    firstName: str(form, 'firstName'), lastName: str(form, 'lastName'),
  };
  let r: Awaited<ReturnType<typeof core<{ outcome?: unknown }>>>;
  try {
    r = await core<{ outcome?: unknown }>(s, '/v1/workspace/counter-recoveries', page, { method: 'POST', body });
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
  const outcome = r.status === 200 && typeof r.body?.outcome === 'string' ? RECOVERY_NOTICE[r.body.outcome] : undefined;
  redirect(`${page}?notice=${outcome ?? (r.status === 400 ? 'wsRecoveryInvalid' : r.status === 403 ? 'wsRecoveryNotAllowed' : 'wsUnavailable')}`);
}

const COUNTER_MANDATE_NOTICE: Record<string, string> = { 'not-matched': 'wsCounterMandateNoMatch', limited: 'wsCounterMandateLimited' };

/**
 * Phase 9 week 3 (J3): a mandate set up at a counter. The agent typed what the identity document shows, the scopes the
 * person said in their own words, the end date, and the two PROPOSED statements (PV-7, Q9-8). The core checks the
 * agent's role and recent sign-in, compares and decides. On "created" the one-time code goes to the session, printed
 * from the next page once; what was typed never goes into a URL or a log here.
 */
export async function mandateAtCounter(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/counter-mandate`;
  if (config().appMode !== 'workspace') redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  const scopes = counterScopesOf(form.getAll('scope'));
  const day = str(form, 'expires');
  if (!scopes.length || !/^\d{4}-\d{2}-\d{2}$/.test(day)) redirect(`${page}?notice=wsCounterMandateInvalid`);
  const body = {
    email: str(form, 'email'), documentType: str(form, 'documentType'), documentNumber: str(form, 'documentNumber'),
    firstName: str(form, 'firstName'), lastName: str(form, 'lastName'), scopes, expiresAt: `${day}T23:59:59.000Z`,
    seenAlone: str(form, 'seenAlone') === 'yes', readBack: str(form, 'readBack') === 'yes',
  };
  type Answer = { outcome?: unknown; mandateId?: unknown; invitationCode?: unknown; scopes?: unknown; expiresAt?: unknown; principalNotified?: { sms?: unknown; email?: unknown } };
  let r: Awaited<ReturnType<typeof core<Answer>>>;
  try {
    r = await core<Answer>(s, '/v1/workspace/counter-mandates', page, { method: 'POST', body });
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
  const a = r.status === 200 ? r.body : undefined;
  if (a?.outcome === 'created' && typeof a.mandateId === 'string' && typeof a.invitationCode === 'string' && typeof a.expiresAt === 'string') {
    store().update(s.id, { counterMandate: {
      mandateId: a.mandateId, code: a.invitationCode, scopes: Array.isArray(a.scopes) ? a.scopes.filter((x): x is string => typeof x === 'string') : scopes,
      expiresAt: a.expiresAt, sms: a.principalNotified?.sms === true, email: a.principalNotified?.email === true,
    } });
    redirect(page);
  }
  const outcome = typeof a?.outcome === 'string' ? COUNTER_MANDATE_NOTICE[a.outcome] : undefined;
  redirect(`${page}?notice=${outcome ?? (r.status === 400 ? 'wsCounterMandateInvalid' : r.status === 429 ? 'wsCounterMandateLimited' : r.status === 403 ? 'wsCounterMandateNotAllowed' : 'wsUnavailable')}`);
}

/**
 * Phase 9 week 4 (P9-SEC1; PROPOSED until Q9-1): a parental or guardianship mandate for a minor, at a counter. The agent
 * typed what the parent's identity document shows, the legal basis, the minor's certificate number and date of birth,
 * and ticked the document check. The core checks the agent's role and recent sign-in, compares and decides; it keeps
 * neither the minor's date of birth nor their name. What was typed never goes into a URL or a log here.
 */
export async function mandateForMinor(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/minor-mandate`;
  if (config().appMode !== 'workspace') redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  const scopes = counterScopesOf(form.getAll('scope'));
  const birth = str(form, 'minorBirthDate');
  if (!scopes.length || !/^\d{4}-\d{2}-\d{2}$/.test(birth)) redirect(`${page}?notice=wsMinorMandateInvalid`);
  const body = {
    email: str(form, 'email'), documentType: str(form, 'documentType'), documentNumber: str(form, 'documentNumber'),
    firstName: str(form, 'firstName'), lastName: str(form, 'lastName'), basis: str(form, 'basis'),
    minorDocumentNumber: str(form, 'minorDocumentNumber'), minorBirthDate: birth, linkChecked: str(form, 'linkChecked') === 'yes', scopes,
  };
  type Answer = { outcome?: unknown; mandateId?: unknown; basis?: unknown; scopes?: unknown; endsOn?: unknown; parentNotified?: { sms?: unknown; email?: unknown }; othersNotified?: unknown };
  let r: Awaited<ReturnType<typeof core<Answer>>>;
  try {
    r = await core<Answer>(s, '/v1/workspace/minor-mandates', page, { method: 'POST', body });
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
  const a = r.status === 200 ? r.body : undefined;
  if (a?.outcome === 'granted' && typeof a.mandateId === 'string' && typeof a.endsOn === 'string' && typeof a.basis === 'string') {
    store().update(s.id, { minorMandate: {
      mandateId: a.mandateId, basis: a.basis, endsOn: a.endsOn, scopes: Array.isArray(a.scopes) ? a.scopes.filter((x): x is string => typeof x === 'string') : scopes,
      sms: a.parentNotified?.sms === true, email: a.parentNotified?.email === true, others: typeof a.othersNotified === 'number' ? a.othersNotified : 0,
    } });
    redirect(page);
  }
  const notice = a?.outcome === 'exists' ? 'wsMinorMandateExists' : typeof a?.outcome === 'string' ? COUNTER_MANDATE_NOTICE[a.outcome] : undefined;
  redirect(`${page}?notice=${notice ?? (r.status === 400 ? 'wsMinorMandateInvalid' : r.status === 403 ? 'wsCounterMandateNotAllowed' : 'wsUnavailable')}`);
}

/**
 * Phase 9 week 4 (J3, "he can revoke the mandate at the counter"): the principal, present with their identity document,
 * has one mandate (its number) or every open one they gave revoked. The core compares and decides, then tells them.
 */
export async function revokeAtCounter(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/counter-revocation`;
  if (config().appMode !== 'workspace') redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  const which = str(form, 'which');
  const mandateId = str(form, 'mandateId').trim().toLowerCase();
  if (which !== 'all' && !UUID.test(mandateId)) redirect(`${page}?notice=wsCounterRevocationInvalid`);
  const body = {
    email: str(form, 'email'), documentType: str(form, 'documentType'), documentNumber: str(form, 'documentNumber'),
    firstName: str(form, 'firstName'), lastName: str(form, 'lastName'), ...(which === 'all' ? { all: true } : { mandateId }),
  };
  type Answer = { outcome?: unknown; revoked?: unknown; principalNotified?: { sms?: unknown; email?: unknown } };
  let r: Awaited<ReturnType<typeof core<Answer>>>;
  try {
    r = await core<Answer>(s, '/v1/workspace/counter-revocations', page, { method: 'POST', body });
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
  const a = r.status === 200 ? r.body : undefined;
  if (a?.outcome === 'revoked' && Array.isArray(a.revoked)) {
    store().update(s.id, { counterRevocation: {
      revoked: a.revoked.filter((x): x is string => typeof x === 'string'), sms: a.principalNotified?.sms === true, email: a.principalNotified?.email === true,
    } });
    redirect(page);
  }
  const notice = a?.outcome === 'nothing-open' ? 'wsCounterRevocationNothingOpen' : typeof a?.outcome === 'string' ? COUNTER_MANDATE_NOTICE[a.outcome] : undefined;
  redirect(`${page}?notice=${notice ?? (r.status === 400 ? 'wsCounterRevocationInvalid' : r.status === 403 ? 'wsCounterMandateNotAllowed' : 'wsUnavailable')}`);
}

/**
 * P8-D4, P8-API4 (week 5): the institution's finance staff reconcile a day again, after settling a difference with the
 * provider or for a day the schedule did not reach. The core checks the role (Cedar reconciliation:run), a recent
 * sign-in and the day; each run is a new batch, shown next. SIMULATED provider only.
 */
export async function runReconciliation(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/reconciliation`;
  if (config().appMode !== 'workspace') redirect(`/${lang}`);
  const day = dayOf(str(form, 'day'));
  if (!day) redirect(`${page}?notice=reconDay`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  let r: Awaited<ReturnType<typeof core>>;
  try {
    r = await core(s, '/v1/admin/reconciliation', page, { method: 'POST', body: { day } });
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?${new URLSearchParams({ notice: 'stepUp', day: day as string })}`);
    throw e;
  }
  const run = r.status === 200 ? runOf(r.body) : null;
  redirect(run ? `${page}/${run.batch.id}?notice=${runNotice(run, r.status)}` : `${page}?notice=${runNotice(null, r.status)}`);
}

/**
 * Phase 9 week 6 (docs/phase-9/09): decisions of a SIMULATED university's approvers on a diploma batch, and on one
 * diploma. Each needs a recent sign-in (step-up); the core decides who may (Cedar ED3, ED4, FED1: never one's own batch).
 * The collection codes of an approval or a replacement are kept in the session for one download, never in a URL.
 */
async function diplomaCall(form: FormData, kind: 'batch' | 'diploma', path: (id: string) => string, body: unknown, done: string, keepCodes = false): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'id'), batch = str(form, 'batch');
  if (config().appMode !== 'workspace') redirect(`/${lang}`);
  const batchId = kind === 'batch' ? id : batch;
  if (!DIPLOMA_UUID.test(id) || !DIPLOMA_UUID.test(batchId)) redirect(`/${lang}/workspace/issuer?notice=diplomaInvalid`);
  const page = `/${lang}/workspace/issuer/batches/${batchId}`;
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  let r: Awaited<ReturnType<typeof core>>;
  try {
    r = await core(s, path(id), page, { method: 'POST', body });
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
  if (keepCodes && r.status === 200) {
    const codes = codesOf(r.body);
    if (codes && codes.length) store().update(s.id, { diplomaCodes: { batchId, at: Date.now(), codes } });
  }
  redirect(`${page}?notice=${decisionNotice(r.status, done)}`);
}

export async function approveDiplomaBatch(form: FormData): Promise<void> {
  await diplomaCall(form, 'batch', (id) => `/v1/workspace/issuer/batches/${id}:approve`, {}, 'diplomaBatchApproved', true);
}

export async function rejectDiplomaBatch(form: FormData): Promise<void> {
  const reason = str(form, 'reason');
  if (!(REJECT_REASONS as readonly string[]).includes(reason)) redirect(`/${langOf(form)}/workspace/issuer/batches/${str(form, 'id')}?notice=diplomaInvalid`);
  await diplomaCall(form, 'batch', (id) => `/v1/workspace/issuer/batches/${id}:reject`, { reason }, 'diplomaBatchRejected');
}

export async function replaceDiplomaCodes(form: FormData): Promise<void> {
  await diplomaCall(form, 'batch', (id) => `/v1/workspace/issuer/batches/${id}:new-collection-codes`, {}, 'diplomaCodesReplaced', true);
}

export async function replaceDiplomaCode(form: FormData): Promise<void> {
  await diplomaCall(form, 'diploma', (id) => `/v1/workspace/issuer/diplomas/${id}:new-collection-code`, {}, 'diplomaCodesReplaced', true);
}

export async function changeDiplomaStatus(form: FormData): Promise<void> {
  const action = str(form, 'action'), reason = str(form, 'reason');
  const fits = (action === 'suspend' && reason === 'under-review') || (action === 'reinstate' && reason === 'review-cleared')
    || (action === 'revoke' && (REVOKE_REASONS as readonly string[]).includes(reason));
  if (!fits) redirect(`/${langOf(form)}/workspace/issuer/batches/${str(form, 'batch')}?notice=diplomaInvalid`);
  await diplomaCall(form, 'diploma', (id) => `/v1/workspace/issuer/diplomas/${id}:${action}`, { reason },
    action === 'revoke' ? 'diplomaRevoked' : action === 'suspend' ? 'diplomaSuspended' : 'diplomaReinstated');
}
