'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { claimNotice, claimOf, claimsPath, FUND, FUNDS, HOLDER_CHECK, REFERENCE } from '@/lib/benefits';
import { UUID } from '@/lib/cases';
import { StepUpRequired } from '@/lib/core';
import { isLang, type Lang } from '@/lib/locales';
import { config, core, currentSession, loginUrl } from '@/server/context';

/**
 * Following a claim at a fund, or stopping (Phase 9 weeks 1-2; P9-F3). POST from this site only (server actions),
 * post/redirect/get with a notice name, never the core's text. When the person acts under a mandate, the call is for the
 * principal: the core checks the mandate covers benefits:submit and logs its use. SIMULATED fund only.
 */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string).trim() : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function citizen(lang: Lang, page: string) {
  if (config().appMode !== 'citizen') redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  return s;
}

/** Follow a claim by its reference and the holder check the fund gave; the check is sent once and never kept. */
export async function followClaim(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/benefits`;
  const fund = str(form, 'fund'), claimReference = str(form, 'claimReference'), holderCheck = str(form, 'holderCheck');
  if (!FUND.test(fund) || !(FUNDS as readonly string[]).includes(fund) || !REFERENCE.test(claimReference) || !HOLDER_CHECK.test(holderCheck)) {
    redirect(`${page}?notice=claimInvalid`);
  }
  const s = await citizen(lang, page);
  try {
    const r = await core(s, claimsPath('/v1/benefits/claims', s.acting?.mandateId), page, { method: 'POST', body: { fund, claimReference, holderCheck } });
    const c = r.status === 200 || r.status === 201 ? claimOf(r.body) : null;
    if (c) redirect(`${page}/${c.id}?notice=${claimNotice(r.status, r.body, 'claimFollowed')}`);
    redirect(`${page}?notice=${claimNotice(r.status, r.body, 'claimFollowed')}`);
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
}

/** Stop following a claim: CIVORA stops asking the fund and telling the person; nothing changes at the fund. */
export async function unfollowClaim(form: FormData): Promise<void> {
  const lang = langOf(form);
  const id = str(form, 'id');
  if (!UUID.test(id)) redirect(`/${lang}/benefits?notice=claimInvalid`);
  const page = `/${lang}/benefits/${id}`;
  const s = await citizen(lang, page);
  try {
    const r = await core(s, claimsPath(`/v1/benefits/claims/${id}`, s.acting?.mandateId), page, { method: 'DELETE' });
    if (r.status === 204) redirect(`/${lang}/benefits?notice=claimStopped`);
    redirect(`${page}?notice=${claimNotice(r.status, r.body, 'claimStopped')}`);
  } catch (e) {
    if (e instanceof StepUpRequired) redirect(`${page}?notice=stepUp`);
    throw e;
  }
}
