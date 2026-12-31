'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { guideLoginUrl, hasGuideHistory, UUID } from '@/lib/guide-admin';
import { isLang, type Lang } from '@/lib/locales';
import { config, currentSession, loginUrl } from '@/server/context';
import { guideHistory } from '@/server/guide-history';

/**
 * The history's actions (10b, P10-D8): turn it on, turn it off (which deletes it, after a confirmation), delete one
 * conversation. POST from this site only (server actions), post/redirect/get. guide-ai checks the person's token and
 * ownership again on every call; these refuse only what it would refuse anyway, before calling it.
 */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string) : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function signedIn(lang: Lang, page: string) {
  if (!hasGuideHistory(config())) redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  return s;
}

/** The notice for what guide-ai answered; a refused Guide token goes through the Guide's sign-in and back. */
function after(status: number, ok: string, page: string): never {
  if (status === 401) redirect(guideLoginUrl(page));
  if (status === 404) redirect(`${page}?notice=guideHistoryNotFound`);
  if (status === 429) redirect(`${page}?notice=guideHistoryBusy`);
  redirect(`${page}?notice=${status === 200 || status === 204 ? ok : 'guideHistoryUnavailable'}`);
}

export async function setGuideHistory(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/guide/history`;
  const turn = str(form, 'turn');
  if (turn !== 'on' && turn !== 'off') redirect(`${page}?notice=guideHistoryUnavailable`);
  // Turning it off deletes every conversation in it: only with the box ticked.
  if (turn === 'off' && str(form, 'confirm') !== 'yes') redirect(`${page}?notice=guideHistoryConfirm`);
  const s = await signedIn(lang, page);
  const r = await guideHistory(s, `/v1/guide/me/history:${turn}`, { method: 'POST', body: {} });
  after(r.status, turn === 'on' ? 'guideHistoryOn' : 'guideHistoryOff', page);
}

export async function deleteGuideConversation(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/guide/history`;
  const id = str(form, 'id');
  if (!UUID.test(id)) redirect(`${page}?notice=guideHistoryNotFound`);
  const s = await signedIn(lang, page);
  const r = await guideHistory(s, `/v1/guide/me/conversations/${id}`, { method: 'DELETE' });
  after(r.status, 'guideHistoryDeleted', page);
}
