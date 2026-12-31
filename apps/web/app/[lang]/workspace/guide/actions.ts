'use server';

import { revalidatePath } from 'next/cache';
import { redirect as navigate } from 'next/navigation';
import { AGENTS, ALL_TENANTS, EVAL_LANGUAGES, hasGuideConsole, REVIEWS, sourceResultOf, staffText, startedRunOf, TENANT_ID, UUID } from '@/lib/guide-admin';
import { isLang, type Lang } from '@/lib/locales';
import { config, currentSession, loginUrl } from '@/server/context';
import { guideAdmin } from '@/server/guide-console';

/**
 * The Guide console's actions (Phase 10 work package 8b, P10-D7): index a source again, withdraw one, start an
 * evaluation run, record a review; stop an agent and resume it (work package 9b). POST from this site only (server actions), post/redirect/get. guide-ai decides who
 * may (roles, tenant) and checks every value again; these only refuse what it would refuse anyway, before calling it.
 */
function redirect(url: string): never {
  revalidatePath('/', 'layout');
  navigate(url);
}
const str = (f: FormData, k: string): string => (typeof f.get(k) === 'string' ? (f.get(k) as string) : '');
const langOf = (f: FormData): Lang => (isLang(str(f, 'lang')) ? (str(f, 'lang') as Lang) : 'ar');

async function signedIn(lang: Lang, page: string) {
  if (!hasGuideConsole(config())) redirect(`/${lang}`);
  const s = await currentSession();
  if (!s) redirect(loginUrl(page));
  return s;
}

/** The notice for an answer guide-ai gave to a change. */
function notice(status: number, ok: string): string {
  if (status === 200 || status === 201 || status === 202) return ok;
  if (status === 403) return 'guideNotAllowed';
  if (status === 404) return 'guideNotFound';
  return 'guideUnavailable';
}

export async function reindexGuideSource(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/guide`;
  const id = str(form, 'id');
  if (!UUID.test(id)) redirect(`${page}?notice=guideNotFound`);
  const s = await signedIn(lang, page);
  const r = await guideAdmin(s, `/v1/admin/corpus/sources/${id}:reindex`, page, { method: 'POST' });
  const changed = r.status === 200 && (r.body as { changed?: unknown } | undefined)?.changed === true;
  redirect(`${page}?notice=${r.status === 200 && sourceResultOf(r.body) ? (changed ? 'guideReindexed' : 'guideUnchanged') : notice(r.status, 'guideUnavailable')}`);
}

export async function withdrawGuideSource(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/guide`;
  const id = str(form, 'id');
  if (!UUID.test(id)) redirect(`${page}?notice=guideNotFound`);
  const reason = staffText(form.get('reason'), 3, 300);
  if (!reason) redirect(`${page}?notice=guideReasonInvalid`);
  const s = await signedIn(lang, page);
  const r = await guideAdmin(s, `/v1/admin/corpus/sources/${id}:withdraw`, page, { method: 'POST', body: { reason } });
  redirect(`${page}?notice=${r.status === 409 ? 'guideNotActive' : r.status === 400 ? 'guideReasonInvalid' : r.status === 200 && sourceResultOf(r.body) ? 'guideWithdrawn' : notice(r.status, 'guideUnavailable')}`);
}

export async function startGuideRun(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/guide/runs`;
  const sets = form.getAll('sets').filter((v): v is 'golden' | 'red-team' => v === 'golden' || v === 'red-team');
  const languages = form.getAll('languages').filter((v): v is (typeof EVAL_LANGUAGES)[number] => typeof v === 'string' && (EVAL_LANGUAGES as readonly string[]).includes(v));
  const rawSample = str(form, 'sample').trim();
  const sample = rawSample === '' ? undefined : Number(rawSample);
  if (!sets.length || (sets.includes('golden') && !languages.length)
    || (sample !== undefined && (!Number.isInteger(sample) || sample < 1 || sample > 1000))) redirect(`${page}?notice=guideRunInvalid`);
  const s = await signedIn(lang, page);
  const body = { sets: [...new Set(sets)], languages: languages.length ? [...new Set(languages)] : [...EVAL_LANGUAGES], ...(sample !== undefined ? { sample } : {}) };
  const r = await guideAdmin(s, '/v1/admin/eval/runs', page, { method: 'POST', body });
  const id = r.status === 202 ? startedRunOf(r.body) : null;
  if (id) redirect(`${page}/${id}?notice=guideRunStarted`);
  redirect(`${page}?notice=${r.status === 409 ? 'guideRunBusy' : r.status === 400 ? 'guideRunInvalid' : notice(r.status, 'guideUnavailable')}`);
}

export async function reviewGuideFeedback(form: FormData): Promise<void> {
  const lang = langOf(form);
  // Back to the queue as it was shown (its filter; not its page: the item may have left this filter).
  const review = REVIEWS.includes(str(form, 'show') as never) || str(form, 'show') === 'all' ? str(form, 'show') : 'new';
  const rating = ['up', 'down', 'all'].includes(str(form, 'showRating')) ? str(form, 'showRating') : 'all';
  const page = `/${lang}/workspace/guide/feedback`;
  const back = (n: string) => `${page}?${new URLSearchParams({ review, rating, notice: n })}`;
  const id = str(form, 'id');
  if (!UUID.test(id)) redirect(back('guideNotFound'));
  const outcome = str(form, 'review');
  const rawNote = str(form, 'note').trim();
  const note = rawNote === '' ? undefined : staffText(rawNote, 1, 600);
  if ((outcome !== 'reviewed' && outcome !== 'corrected') || note === null) redirect(back('guideReviewInvalid'));
  const s = await signedIn(lang, page);
  const r = await guideAdmin(s, `/v1/admin/feedback/${id}:review`, page, { method: 'POST', body: { review: outcome, ...(note ? { note } : {}) } });
  redirect(back(r.status === 400 ? 'guideReviewInvalid' : notice(r.status, 'guideReviewed')));
}

/** The agent and scope of a stop from the form: a tenant's id, or the whole cell when the field is empty or '*'. */
function stopTarget(form: FormData): { agent: (typeof AGENTS)[number]; tenant: string | null } | 'agent' | 'tenant' {
  const agent = str(form, 'agent');
  if (!(AGENTS as readonly string[]).includes(agent)) return 'agent';
  const raw = str(form, 'tenant').trim().toLowerCase();
  if (raw === '' || raw === ALL_TENANTS) return { agent: agent as (typeof AGENTS)[number], tenant: null };
  return TENANT_ID.test(raw) ? { agent: agent as (typeof AGENTS)[number], tenant: raw } : 'tenant';
}

export async function stopGuideAgent(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/guide`;
  const t = stopTarget(form);
  if (t === 'agent') redirect(`${page}?notice=guideNotFound`);
  if (t === 'tenant') redirect(`${page}?notice=guideTenantInvalid`);
  const reason = staffText(form.get('reason'), 3, 300);
  if (!reason) redirect(`${page}?notice=guideReasonInvalid`);
  const s = await signedIn(lang, page);
  const r = await guideAdmin(s, `/v1/admin/agents/${t.agent}:stop`, page, { method: 'POST', body: { reason, ...(t.tenant ? { tenant: t.tenant } : {}) } });
  redirect(`${page}?notice=${r.status === 409 ? 'guideAlreadyStopped' : r.status === 400 ? 'guideStopInvalid' : notice(r.status, 'guideAgentStopped')}`);
}

export async function resumeGuideAgent(form: FormData): Promise<void> {
  const lang = langOf(form);
  const page = `/${lang}/workspace/guide`;
  const t = stopTarget(form);
  if (t === 'agent' || t === 'tenant') redirect(`${page}?notice=guideNotFound`);
  const reason = staffText(form.get('reason'), 3, 300);
  if (!reason) redirect(`${page}?notice=guideReasonInvalid`);
  const s = await signedIn(lang, page);
  const r = await guideAdmin(s, `/v1/admin/agents/${t.agent}:resume`, page, { method: 'POST', body: { reason, ...(t.tenant ? { tenant: t.tenant } : {}) } });
  redirect(`${page}?notice=${r.status === 409 ? 'guideNotStopped' : r.status === 400 ? 'guideStopInvalid' : notice(r.status, 'guideAgentResumed')}`);
}
