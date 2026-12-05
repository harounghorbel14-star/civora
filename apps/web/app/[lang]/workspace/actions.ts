'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { CODE, stepNotice, UUID } from '@/lib/cases';
import { StepUpRequired } from '@/lib/core';
import { isLang, type Lang } from '@/lib/locales';
import { config, core, currentSession, loginUrl } from '@/server/context';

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
